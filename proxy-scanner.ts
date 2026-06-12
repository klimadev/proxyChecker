import { ProxyAgent } from 'undici';
import { SocksProxyAgent } from 'socks-proxy-agent';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import pLimit from 'p-limit';
import { probeViaIpify, type ProxyFetch } from './proxy-probe.js';
import { type ProxyResult, type ScoredProxyResult } from './proxy-results.js';
import { normalizeProxySourceEntries } from './proxy-source.js';
import {
  CLOUD_PROVIDERS,
  ISP_CACHE_FILE,
  PROXY_SOURCE_URLS,
  SCANNER_DEFAULTS,
  type Protocol,
} from './proxy-config.js';
import { readProxyResults } from './proxy-storage.js';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface IspInfo {
  status: string;
  country: string;
  city: string;
  isp: string;
  org: string;
}

export interface TestProxyOptions {
  /** Raw proxy string (e.g. "192.168.0.1:8080" or "socks5://...") */
  proxyStr: string;
  /** Verbose per-step logging */
  isTestMode: boolean;
  /**
   * When `true`, result includes `isCloud` — both datacenter and residential proxies are kept.
   * When `false`, datacenter proxies are filtered out and result includes `isResidential` instead.
   */
  includeCloud: boolean;
  /** Only test proxies matching these protocols (e.g. ['http', 'socks5']). Default: all. */
  acceptedProtocols?: Set<Protocol>;
  /** Per-request timeout for the ipify probe (ms). */
  probeTimeoutMs?: number;
}

// ── SOCKS Fetch (Node http/https modules) ────────────────────────────────────────
//
// Node 24's native `fetch()` silently ignores `http.Agent` instances (including
// `SocksProxyAgent`). SOCKS proxies MUST use Node's built-in `http.request` /
// `https.request` which correctly route through an `http.Agent`.
//
// This helper wraps that into a minimal Response-compatible object so callers
// (e.g. probeViaIpify) don't need to know the transport details.

function socksFetch(
  url: string | URL,
  agent: http.Agent,
  init?: RequestInit,
): Promise<Response> {
  const parsed = new URL(url);
  const mod = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = mod.request(
      parsed,
      {
        agent,
        method: init?.method || 'GET',
        signal: init?.signal as AbortSignal | undefined,
        headers: init?.headers as Record<string, string> | undefined,
        // follow redirects by default (like fetch does)
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const headers = new Headers();
          if (res.headers) {
            for (const [k, v] of Object.entries(res.headers)) {
              if (v) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
            }
          }
          // Minimal Response-compatible object
          resolve({
            ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers,
            body: null as unknown as ReadableStream, // not used by callers
            bodyUsed: false,
            redirected: false,
            type: 'basic' as ResponseType,
            url: parsed.href,
            clone: () => this,
            arrayBuffer: async () => body.buffer as ArrayBuffer,
            blob: async () => new Blob([body]),
            formData: async () => { throw new Error('not implemented'); },
            json: async () => JSON.parse(body.toString()),
            text: async () => body.toString(),
          } as Response);
        });
      },
    );

    req.on('error', (err) => {
      // Map ECONNRESET / ETIMEDOUT / socket hangup into an AbortError-like
      // so the caller's AbortSignal timeout logic treats it consistently.
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
          (err as NodeJS.ErrnoException).code === 'ETIMEDOUT' ||
          (err as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
        const abort = new DOMException('socket error', 'AbortError');
        reject(abort);
      } else {
        reject(err);
      }
    });

    req.end();
  });
}

// ── Proxy Connector ─────────────────────────────────────────────────────────────
//
// Wraps the two different proxy APIs (undici Dispatcher for HTTP/S,
// http.Agent for SOCKS) behind a single `fetch()` callable.

interface ProxyConnector {
  fetch: ProxyFetch;
  close: () => void;
}

/**
 * Create a `fetch` wrapper that routes through the given proxy.
 *
 * - HTTP / HTTPS → uses **undici.ProxyAgent** (native C++, fast)
 * - SOCKS4/SOCKS5 → uses **socks-proxy-agent** (JS, best available)
 * - Unsupported protocol → returns `null`
 */
/**
 * Create a `fetch` wrapper that routes through the given proxy.
 *
 * - HTTP / HTTPS → uses **undici.ProxyAgent** (native C++, fast)
 * - SOCKS4/SOCKS5 → uses **socks-proxy-agent** (JS, best available)
 * - Unsupported protocol → returns `null`
 *
 * Both agents receive an explicit timeout so unresponsive proxies don't
 * hang the pool forever — `AbortSignal.timeout` alone is insufficient for
 * SOCKS (the handshake can stall past the signal deadline).
 */
export function createConnector(proxyUrl: string): ProxyConnector | null {
  const timeout = SCANNER_DEFAULTS.pingTimeoutMs;

  if (proxyUrl.startsWith('socks')) {
    const agent = new SocksProxyAgent(proxyUrl, { timeout });
    return {
      fetch: (url, init) => socksFetch(url, agent, init),
      close: () => agent.destroy(),
    };
  }

  if (proxyUrl.startsWith('http')) {
    // undici's ProxyAgent handles both HTTP and HTTPS targets through
    // HTTP CONNECT tunnels — native C++, less JS overhead.
    const dispatcher = new ProxyAgent(proxyUrl);
    return {
      fetch: (url, init) => fetch(url, { ...init, dispatcher }),
      close: () => dispatcher.close(),
    };
  }

  return null;
}

// ── ISP Lookup (cached, proxy-routed, rate-limited fallback) ────────────────────

/** In-memory cache: ip → IspInfo. Avoids redundant lookups and saves rate-limit quota. */
const ispCache = new Map<string, IspInfo>();

/** Delay between direct fallback requests (ip-api.com free tier: 45/min). */
const ISP_RATE_LIMIT_MS = 1_500;
/** Per-request timeout for the direct fallback. */
const ISP_TIMEOUT_MS = 5_000;
/** Per-request timeout for the proxy-routed lookup. */
const ISP_VIA_PROXY_TIMEOUT_MS = 5_000;

/** Serial queue for the direct fallback (only one IP origin → rate limit applies). */
const ispQueue = pLimit(1);

/**
 * Resolve ISP / geo information for a proxy IP.
 *
 * Strategy (in order):
 *  1. In-memory cache → instant if we've looked up this IP before.
 *  2. Via the proxy itself (reuses `proxyFetch`) → each proxy has its own IP origin,
 *     so no rate limit applies. Fast and scalable.
 *  3. Direct fallback (rate-limited to ~40 req/min) → used only when the proxy
 *     couldn't route the request.
 *
 * @param ip         – The proxy IP to look up.
 * @param proxyFetch – Optional fetch wrapper that routes through the proxy.
 *                     When provided, the lookup is attempted through the proxy
 *                     first (bypasses per-IP rate limits).
 * @param skipRateLimit – If `true`, the direct fallback skips the 1.5 s delay.
 */
export async function checkISP(ip: string, proxyFetch?: ProxyFetch, skipRateLimit = false): Promise<IspInfo> {
  // ── Ensure persistent cache is loaded ──
  await loadISPCache();

  // ── Cache hit ──
  const cached = ispCache.get(ip);
  if (cached) return cached;

  // ── Try via proxy (each proxy is a different IP origin → no rate limit) ──
  if (proxyFetch) {
    try {
      const res = await proxyFetch(
        `http://ip-api.com/json/${ip}?fields=status,country,city,isp,org`,
        { signal: AbortSignal.timeout(ISP_VIA_PROXY_TIMEOUT_MS) },
      );
      const data = (await res.json()) as IspInfo;
      if (data.status !== 'fail') {
        ispCache.set(ip, data);
        return data;
      }
    } catch {
      // Proxy couldn't route the request → fall through to direct fallback.
    }
  }

  // ── Direct fallback (rate-limited) ──
  return checkISPdirect(ip, skipRateLimit);
}

/**
 * Rate-limited direct ISP lookup (≈40 req/min).
 *
 * Only invoked when the proxy-routed lookup fails (e.g. the proxy is
 * reachable for GET requests but can't tunnel to ip-api.com).
 */
async function checkISPdirect(ip: string, skipRateLimit = false): Promise<IspInfo> {
  return ispQueue(async () => {
    if (!skipRateLimit) {
      // Jitter around 1500ms to avoid a deterministic pattern
      const jitter = Math.random() * 1000 - 500;
      await new Promise(resolve => setTimeout(resolve, ISP_RATE_LIMIT_MS + jitter));
    }

    const res = await fetch(
      `http://ip-api.com/json/${ip}?fields=status,country,city,isp,org`,
      { signal: AbortSignal.timeout(ISP_TIMEOUT_MS) },
    );
    const data = (await res.json()) as IspInfo;

    // ip-api returns { status: "fail" } for invalid IPs or rate-limit hits
    if (data.status === 'fail') {
      return { status: 'fail', country: '', city: '', isp: 'Unknown', org: '' };
    }

    ispCache.set(ip, data);
    return data;
  });
}

// ── Persistent ISP Cache ────────────────────────────────────────────────────────

/** Whether `ispCache` has been loaded from disk this session. */
let ispCacheLoaded = false;

/**
 * Load the persistent ISP cache from disk into the in-memory map.
 *
 * Safe to call multiple times — only loads once.
 */
export async function loadISPCache(): Promise<void> {
  if (ispCacheLoaded) return;
  ispCacheLoaded = true;

  try {
    const raw = await fs.readFile(ISP_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, IspInfo>;
    for (const [ip, info] of Object.entries(parsed)) {
      ispCache.set(ip, info);
    }
  } catch (err) {
    // ENOENT → first run, nothing to load. Other errors are harmless.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`⚠️  Ignoring corrupt ISP cache (${ISP_CACHE_FILE}): ${(err as Error).message}`);
    }
  }
}

/**
 * Persist the in-memory ISP cache to disk so future scans can read it.
 *
 * Call this once at the end of a scan to save newly-discovered IPs.
 */
export async function saveISPCache(): Promise<void> {
  try {
    const obj: Record<string, IspInfo> = {};
    for (const [ip, info] of ispCache) {
      obj[ip] = info;
    }
    await fs.writeFile(ISP_CACHE_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.warn(`⚠️  Could not save ISP cache: ${(err as Error).message}`);
  }
}

// ── History-based Prioritisation ────────────────────────────────────────────────

/**
 * Sort proxies so that those belonging to historically high-scoring ISPs
 * are tested first.
 *
 * @param proxies – Raw proxy URL list from `fetchProxySources()`.
 * @param history – Scored results from a previous scan (e.g. `bons_proxies.json`).
 * @returns A new array ordered by priority (best ISPs first).
 */
export function sortProxiesByHistory(proxies: string[], history: ScoredProxyResult[]): string[] {
  // ── Aggregate average score per ISP from history ──
  const scoreByIsp = new Map<string, number>();
  const countByIsp = new Map<string, number>();

  for (const entry of history) {
    const isp = entry.isp;
    const prev = scoreByIsp.get(isp) ?? 0;
    scoreByIsp.set(isp, prev + (entry.score ?? 0));
    countByIsp.set(isp, (countByIsp.get(isp) ?? 0) + 1);
  }

  const avgScoreByIsp = new Map<string, number>();
  for (const [isp, total] of scoreByIsp) {
    avgScoreByIsp.set(isp, total / (countByIsp.get(isp) ?? 1));
  }

  // ── Assign priority to each proxy ──
  const withPriority: Array<{ proxy: string; priority: number }> = [];

  for (const proxy of proxies) {
    const ip = proxy.split('://')[1]?.split(':')[0];
    let priority = 1; // default: medium

    if (ip) {
      const cached = ispCache.get(ip);
      if (cached && cached.isp) {
        const avgScore = avgScoreByIsp.get(cached.isp);
        if (avgScore !== undefined) {
          if (avgScore > 50) priority = 0; // high
          else if (avgScore >= 30) priority = 1; // medium
          else priority = 2; // low
        }
      }
    }

    withPriority.push({ proxy, priority });
  }

  // ── Sort by priority, then by original position as tiebreaker ──
  return withPriority
    .sort((a, b) => a.priority - b.priority)
    .map(p => p.proxy);
}

// ── Cloud Classification ────────────────────────────────────────────────────────

/**
 * Determine whether a proxy IP belongs to a datacenter/cloud provider.
 *
 * Uses two layers of heuristics (both derived from ip-api data already at hand):
 *
 * 1. **Substring match** against a known list of cloud providers (e.g. "Amazon",
 *    "DigitalOcean"). Catches the obvious cases.
 * 2. **ISP vs ORG comparison** — when `isp` and `org` differ *and* the org name
 *    contains datacenter-like keywords, it's likely leased infrastructure rather
 *    than a residential connection.
 */
export function classifyCloud(geoData: IspInfo): boolean {
  // ── Layer 1: known cloud/hosting providers ──
  const name = (geoData.isp || geoData.org || '').toLowerCase();
  const matchedProvider = CLOUD_PROVIDERS.some(p =>
    // Word-boundary match: "Amazon" matches "DigitalOcean, Amazon" but NOT "Amazonas Telecom"
    new RegExp(`\\b${p.toLowerCase()}\\b`).test(name) ||
    (geoData.org && new RegExp(`\\b${p.toLowerCase()}\\b`).test(geoData.org.toLowerCase())),
  );
  if (matchedProvider) return true;

  // ── Layer 2: ISP/ORG mismatch with datacenter hints ──
  if (geoData.isp && geoData.org && geoData.isp !== geoData.org) {
    const orgLower = geoData.org.toLowerCase();
    const dcHints = ['data center', 'datacenter', 'hosting', 'cloud',
                     'colo', 'asn', 'network', 'communications'];
    if (dcHints.some(h => orgLower.includes(h))) return true;
  }

  return false;
}

// ── Source Fetching ────────────────────────────────────────────────────────────

/** CDN URL that aggregates several free proxy lists. */
const AGGREGATE_SOURCE_URL =
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt';

/** Timeout for fetching a source list through a cached proxy. */
const PROXY_FETCH_TIMEOUT_MS = 15_000;

/**
 * Try to fetch a URL using the best proxies from a previous scan as tunnels.
 *
 * Each proxy is a different IP origin, so we avoid IP-based blocking and
 * distribute the load. Falls back to a direct fetch when no cached proxies
 * are available or all proxy attempts fail.
 */
async function fetchWithProxyFallback(url: string, directTimeoutMs: number): Promise<string> {
  // ── Attempt #1: via cached proxies (uses createConnector for native perf) ──
  try {
    const cached = await readProxyResults('./bons_proxies.json');
    const httpProxies = cached.filter(p => p.proxy.startsWith('http'));
    const topProxies = httpProxies.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 5);

    if (topProxies.length > 0) {
      const fetches = topProxies.map(p => {
        const connector = createConnector(p.proxy);
        if (!connector) throw new Error(`unsupported proxy: ${p.proxy}`);
        const { fetch: pf, close } = connector;
        return pf(url, { signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS) }).finally(close);
      });

      return await Promise.any(fetches);
    }
  } catch {
    // All proxies failed or no cached proxies → fall through to direct.
  }

  // ── Attempt #2: direct fetch ──
  const res = await fetch(url, { signal: AbortSignal.timeout(directTimeoutMs) });
  return res.text();
}

/**
 * Fetch, parse, and deduplicate proxies from all configured source URLs.
 *
 * First tries to use cached proxies from a previous scan as tunnels (avoids
 * IP-based blocking). Falls back to a direct parallel fetch if that fails.
 *
 * Every `fetch` call is protected by `sourceFetchTimeoutMs` (default 30 s).
 */
export async function fetchProxySources(): Promise<string[]> {
  const directTimeout = SCANNER_DEFAULTS.sourceFetchTimeoutMs;

  try {
    const text = await fetchWithProxyFallback(AGGREGATE_SOURCE_URL, directTimeout);
    return normalizeProxySourceEntries(text);
  } catch {
    // Fallback: fetch all 5 sources in parallel directly.
    const fetchOpts = { signal: AbortSignal.timeout(directTimeout) };

    const [aggregate, ...sources] = await Promise.all([
      fetch(AGGREGATE_SOURCE_URL, fetchOpts).then(r => r.text()),
      ...PROXY_SOURCE_URLS.map(url => fetch(url, fetchOpts).then(r => r.text())),
    ]);

    return normalizeProxySourceEntries([aggregate, ...sources].join('\n'));
  }
}

// ── Shared Proxy Test ──────────────────────────────────────────────────────────

/**
 * Test a single proxy: measure connectivity + latency via ipify, look up ISP
 * and geo, classify as cloud or residential, and return a scored result.
 *
 * Returns `null` when the proxy is unreachable, unsupported, or excluded by
 * `includeCloud`.
 *
 * ### What changed (fast-path refactor):
 * - Removed the download-speed test (3× HEAD + Cloudflare download)
 * - Merged connectivity + latency into a single ipify GET
 * - Score is now latency‑only (ping → 0–100)
 * - HTTP/S proxies use undici ProxyAgent (native C++) instead of https-proxy-agent
 */
export async function testProxy(options: TestProxyOptions): Promise<ProxyResult | null> {
  const { proxyStr, isTestMode, includeCloud } = options;

  let formattedProxy = proxyStr;
  if (!formattedProxy.includes('://')) {
    formattedProxy = `http://${formattedProxy}`;
  }

  const connector = createConnector(formattedProxy);
  if (!connector) return null;

  try {
    // ── Protocol filter ──
    if (options.acceptedProtocols) {
      const scheme = formattedProxy.split('://')[0]?.toLowerCase() as Protocol;
      if (!options.acceptedProtocols.has(scheme)) return null;
    }

    // ── Unified connectivity + latency probe via ipify ──
    if (isTestMode) console.log(`🔍 Testando: ${formattedProxy}...`);
    const probe = await probeViaIpify(connector.fetch, options.probeTimeoutMs ?? 5_000);
    if (!probe.ok) {
      if (isTestMode) console.log(`❌ ipify: ${probe.error}`);
      return null;
    }
    if (isTestMode) console.log(`✅ Conectado (IP: ${probe.ip}, ${probe.ping}ms)`);

    // ── ISP / Geo ──
    if (isTestMode) console.log(`⏳ Checando ISP...`);
    const geoData = await checkISP(probe.ip, connector.fetch, isTestMode);
    const ispName = geoData.isp || geoData.org || 'Desconhecido';

    const isCloud = classifyCloud(geoData);
    if (!includeCloud && isCloud) return null;

    // ── Result (no speed — removed for performance) ──
    if (isTestMode) console.log(`✅ ISP: ${ispName} (${geoData.country}) ${isCloud ? '💎' : '🏠'}`);

    return {
      proxy: formattedProxy,
      ping: probe.ping,
      p95Ping: probe.ping,
      successRate: 1,
      mbps: 0,
      isp: ispName,
      country: geoData.country || 'Unknown',
      ...(includeCloud ? { isCloud } : { isResidential: !isCloud }),
    };
  } catch (e) {
    if (isTestMode) console.log(`❌ Erro: ${(e as Error).message}`);
    return null;
  } finally {
    connector.close();
  }
}
