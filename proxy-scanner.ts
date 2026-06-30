import { ProxyAgent } from 'undici';
import { SocksProxyAgent } from 'socks-proxy-agent';
import http from 'node:http';
import https from 'node:https';
import pLimit from 'p-limit';
import { probeViaIpApi, type ProxyFetch } from './proxy-probe.js';
import type { ProxyResult, ProxyTestOutcome } from './proxy-results.js';
import { normalizeProxySourceEntriesTagged, type TaggedEntry } from './proxy-source.js';
import {
  CLOUD_PROVIDERS,
  PROXY_SOURCE_URLS,
  SCANNER_DEFAULTS,
  type Protocol,
} from './proxy-config.js';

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
// (e.g. probeViaIpApi) don't need to know the transport details.

function socksFetch(
  url: string | URL,
  agent: http.Agent,
  init?: RequestInit,
  rejectUnauthorized = false,
  timeoutMs?: number,
): Promise<Response> {
  const parsed = new URL(url);
  const mod = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const headers = { ...(init?.headers as Record<string, string> || {}) };
    let bodyData: Buffer | undefined;

    if (init?.body) {
      bodyData = Buffer.from(init.body as string);
      headers['Content-Length'] = String(bodyData.length);
    }

    // ── Hard timeout guard ──
    // setTimeout + req.destroy() at the Promise level ensures the request is
    // killed at timeoutMs regardless of whether the SOCKS handshake, the TCP
    // connection, or the proxy agent is stuck. Doesn't depend on signal
    // propagation or socket events — works for every failure mode.
    const guard = timeoutMs ? setTimeout(() => req.destroy(new Error('timeout')), timeoutMs) : undefined;
    const disarm = () => clearTimeout(guard);

    const req = mod.request(
      parsed,
      {
        agent,
        method: init?.method || 'GET',
        signal: init?.signal as AbortSignal | undefined,
        headers,
        rejectUnauthorized,
      },
      (res) => {
        disarm();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const hdrs = new Headers();
          if (res.headers) {
            for (const [k, v] of Object.entries(res.headers)) {
              if (v) hdrs.set(k, Array.isArray(v) ? v.join(', ') : v);
            }
          }
          resolve({
            ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers: hdrs,
            body: null as unknown as ReadableStream,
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
      disarm();
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
          (err as NodeJS.ErrnoException).code === 'ETIMEDOUT' ||
          (err as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
        const abort = new DOMException('socket error', 'AbortError');
        reject(abort);
      } else {
        reject(err);
      }
    });

    req.on('close', disarm);
    req.on('finish', disarm);

    // Abort signal: kills the request + underlying socket during SOCKS handshake
    const signal = init?.signal as AbortSignal | undefined;
    if (signal) {
      if (signal.aborted) {
        req.destroy(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
      } else {
        signal.addEventListener('abort', () => {
          req.destroy(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      }
    }

    // Socket timeout: safety net for unresponsive SOCKS handshakes
    // (fires after the socket is assigned — only covers the HTTP phase)
    if (timeoutMs) {
      req.on('socket', (socket) => {
        if (socket.connecting || socket.readyState !== 'open') {
          socket.setTimeout(timeoutMs);
          socket.on('timeout', () => {
            req.destroy(new Error('timeout'));
          });
        }
      });
    }

    if (bodyData) {
      req.write(bodyData);
    }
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
export function createConnector(proxyUrl: string, rejectUnauthorized = false, timeoutMs?: number): ProxyConnector | null {
  const timeout = timeoutMs ?? SCANNER_DEFAULTS.pingTimeoutMs;

  if (proxyUrl.startsWith('socks')) {
    const agent = new SocksProxyAgent(proxyUrl, { timeout, connectTimeout: timeout });
    return {
      fetch: (url, init) => socksFetch(url, agent, init, rejectUnauthorized, timeout),
      close: () => agent.destroy(),
    };
  }

  if (proxyUrl.startsWith('http')) {
    // undici's ProxyAgent handles both HTTP and HTTPS targets through
    // HTTP CONNECT tunnels — native C++, less JS overhead.
    // Pass requestTls so cert validation works for HTTPS targets.
    const dispatcher = new ProxyAgent({
      uri: proxyUrl,
      requestTls: { rejectUnauthorized },
    });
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

/** Per-request timeout for the direct fallback. */
const ISP_TIMEOUT_MS = 5_000;

/** Pool for the direct fallback (ip-api.com free tier: 45 req/min). */
const ispQueue = pLimit(45);

/**
 * Resolve ISP / geo information for a proxy IP.
 *
 * Strategy:
 *  1. In-memory cache → instant if we've looked up this IP before.
 *  2. In test mode: try via the proxy itself (bypasses per-IP rate limits).
 *     In bulk mode this is skipped — SOCKS proxies rarely tunnel HTTP to
 *     ip-api.com, and a 5s timeout per proxy kills throughput.
 *  3. Direct fallback (pool of 45, ip-api free tier: 45 req/min) → used when
 *     cache miss or proxy-routed lookup failed.
 *
 * @param ip         – The proxy IP to look up.
 * @param proxyFetch – Optional fetch wrapper that routes through the proxy.
 *                     Only used in test mode (bulk mode skips it).
 * @param skipRateLimit – If `true`, the direct fallback skips the rate-limit.
 */
export async function checkISP(ip: string, proxyFetch?: ProxyFetch, skipRateLimit = false): Promise<IspInfo> {
  // ── Cache hit ──
  const cached = ispCache.get(ip);
  if (cached) return cached;

  // ── Via proxy (test mode only — in bulk it wastes 5s per proxy) ──
  if (skipRateLimit && proxyFetch) {
    try {
      const res = await proxyFetch(
        `http://ip-api.com/json/${ip}?fields=status,country,city,isp,org`,
        { signal: AbortSignal.timeout(ISP_TIMEOUT_MS) },
      );
      const data = (await res.json()) as IspInfo;
      if (data.status !== 'fail') {
        ispCache.set(ip, data);
        return data;
      }
    } catch {
      // Fall through to direct fallback.
    }
  }

  // ── Direct fallback (pool of 45 concurrent slots) ──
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

/**
 * Fetch, parse, and deduplicate proxies from all configured source URLs.
 *
 * Fetches every source in parallel (Promise.allSettled), so a single failure
 * doesn't kill the rest. Every fetch is protected by `sourceFetchTimeoutMs`.
 * Each entry is tagged with the provider it came from so the TUI can show
 * "this proxy is from proxyscrape-v4", "from gfpcom-s5", etc.
 */
export async function fetchProxySources(): Promise<TaggedEntry[]> {
  const fetchOpts = { signal: AbortSignal.timeout(SCANNER_DEFAULTS.sourceFetchTimeoutMs) };

  const sources = PROXY_SOURCE_URLS;
  const results = await Promise.allSettled(
    sources.map(src =>
      fetch(src.url, fetchOpts).then(r => r.text()),
    ),
  );

  const tagged: TaggedEntry[] = [];
  results.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    // ponytail: avoid `push(...huge)` — gfpcom-s5 has ~470k entries per source,
    // spread on push blows the call stack.
    const entries = normalizeProxySourceEntriesTagged(r.value, sources[i].provider);
    for (const e of entries) tagged.push(e);
  });

  if (tagged.length === 0) {
    throw new Error('Todas as fontes de proxy falharam');
  }

  // Dedupe across sources — first-seen provider wins (more reliable: jsdelivr CDN before raw github).
  const seen = new Set<string>();
  return tagged.filter(t => (seen.has(t.entry) ? false : (seen.add(t.entry), true)));
}

// ── Shared Proxy Test ──────────────────────────────────────────────────────────

/**
 * Test a single proxy: measure connectivity + latency via ip-api, look up ISP
 * and geo, classify as cloud or residential.
 *
 * Returns a `ProxyTestOutcome` with an explicit `reason` — every proxy either
 * passes (reason === 'passed') or fails with a descriptive cause.
 *
 * Always returns an outcome object, never null/undefined.
 */
export async function testProxy(options: TestProxyOptions): Promise<ProxyTestOutcome> {
  const { proxyStr, isTestMode, includeCloud } = options;

  let formattedProxy = proxyStr;
  if (!formattedProxy.includes('://')) {
    formattedProxy = `http://${formattedProxy}`;
  }

  const connector = createConnector(formattedProxy, false, options.probeTimeoutMs ?? SCANNER_DEFAULTS.pingTimeoutMs);
  if (!connector) {
    return { proxy: proxyStr, passed: false, reason: 'Falha ao criar conector — protocolo não suportado' };
  }

  try {
    // ── Protocol filter ──
    if (options.acceptedProtocols) {
      const scheme = formattedProxy.split('://')[0]?.toLowerCase() as Protocol;
      if (!options.acceptedProtocols.has(scheme)) {
        return { proxy: proxyStr, passed: false, reason: `Protocolo ${scheme} não está nos aceitos` };
      }
    }

    // ── Teste unificado: ip-api pelo proxy (latencia + IP + ISP, 1 request) ──
    if (isTestMode) console.log('📡 Testando:', formattedProxy);
    const probe = await probeViaIpApi(connector.fetch, options.probeTimeoutMs ?? SCANNER_DEFAULTS.pingTimeoutMs);

    if (!probe.ok) {
      if (isTestMode) console.log('❌', probe.error);
      const reason = mapProbeError(probe.error);
      return { proxy: formattedProxy, passed: false, reason };
    }

    if (isTestMode) console.log('✅', probe.ip, '·', probe.ping + 'ms ·', probe.isp, '(' + probe.country + ')');

    const isCloud = classifyCloud({
      isp: probe.isp || '',
      org: probe.org || '',
      country: probe.country || '',
      city: probe.city || '',
      status: 'ok',
    });
    if (!includeCloud && isCloud) {
      return { proxy: formattedProxy, passed: false, reason: `Proxy de datacenter/cloud (${probe.isp || 'desconhecido'}) — apenas residenciais` };
    }

    // ── HTTPS Reachability: test proxy can reach real-world HTTPS sites ──
    // Probes both web.whatsapp.com and ipify API — both must respond for proxy to be OK.
    const httpsConn = createConnector(formattedProxy, true, SCANNER_DEFAULTS.pingTimeoutMs);
    if (httpsConn) {
      try {
        const [whatsappOk, ipifyOk] = await Promise.all([
          httpsConn.fetch('https://web.whatsapp.com', { signal: AbortSignal.timeout(4_000) }).then(r => r.ok).catch(() => false),
          httpsConn.fetch('https://api.ipify.org', { signal: AbortSignal.timeout(4_000) }).then(r => r.ok).catch(() => false),
        ]);
        if (!whatsappOk) {
          return { proxy: formattedProxy, passed: false, reason: 'HTTPS: web.whatsapp.com não respondeu' };
        }
        if (!ipifyOk) {
          return { proxy: formattedProxy, passed: false, reason: 'HTTPS: api.ipify.org não respondeu' };
        }
      } finally {
        httpsConn.close();
      }
    }

    return {
      proxy: formattedProxy,
      passed: true,
      reason: 'passed',
      ping: probe.ping,
      isp: probe.isp || 'Unknown',
      country: probe.country || 'Unknown',
      isCloud,
      isResidential: !isCloud,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isTestMode) console.log(`❌ Erro: ${msg}`);
    return { proxy: formattedProxy, passed: false, reason: `Erro interno: ${msg}` };
  } finally {
    connector.close();
  }
}

/** Map ip-api probe errors to cleaner user-facing reasons. */
function mapProbeError(error: string | undefined): string {
  if (!error) return 'Falha no probe — sem resposta';
  if (error.includes('timed out') || error.includes('AbortError') || error.includes('timeout')) return `timeout (${SCANNER_DEFAULTS.pingTimeoutMs / 1000}s)`;
  if (error.includes('ECONNREFUSED')) return 'Conexão recusada';
  if (error.includes('ENOTFOUND') || error.includes('DNS')) return 'Falha de DNS';
  if (error.includes('ECONNRESET')) return 'Conexão resetada';
  if (error.includes('ip-api fail')) return 'ip-api rejeitou (IP inválido ou rate limit)';
  if (error.startsWith('HTTP ')) return error;
  return error.length > 80 ? error.slice(0, 80) + '…' : error;
}
