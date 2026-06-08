import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import type { Agent } from 'node:http';
import pLimit from 'p-limit';
import { measureAdaptiveSpeed, measureProxyLatency, type LatencyProbeResult } from './proxy-probe.js';
import { type ProxyResult } from './proxy-results.js';
import { normalizeProxySourceEntries } from './proxy-source.js';
import { CLOUD_PROVIDERS, PROXY_SOURCE_URLS, SCANNER_DEFAULTS } from './proxy-config.js';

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
  /** Target URL for latency HEAD requests */
  targetUrl: string;
  /** Per-request timeout for latency probes (ms) */
  pingTimeoutMs: number;
  /** Timeout for the download speed test (ms) */
  speedTestTimeoutMs: number;
  /** Number of HEAD attempts for latency measurement */
  latencyAttempts: number;
  /**
   * Optional override for deciding when to run the speed test.
   * Default: `isTestMode || latency.medianPing < 800 || latency.successRate >= 0.67`
   */
  speedTestCondition?: (latency: LatencyProbeResult, isCloud: boolean) => boolean;
}

// ── Agent Factory ──────────────────────────────────────────────────────────────

export function getAgent(proxyUrl: string): Agent | null {
  if (proxyUrl.startsWith('socks')) return new SocksProxyAgent(proxyUrl);
  if (proxyUrl.startsWith('http')) return new HttpsProxyAgent(proxyUrl);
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
 *  2. Via the proxy itself (reuses `agent`) → each proxy has its own IP origin,
 *     so no rate limit applies. Fast and scalable.
 *  3. Direct fallback (rate-limited to ~40 req/min) → used only when the proxy
 *     couldn't route the request.
 *
 * @param ip     – The proxy IP to look up.
 * @param agent  – Optional proxy agent. When provided, the lookup is attempted
 *                 through the proxy first (bypasses per-IP rate limits).
 * @param skipRateLimit – If `true`, the direct fallback skips the 1.5 s delay.
 */
export async function checkISP(ip: string, agent?: Agent, skipRateLimit = false): Promise<IspInfo> {
  // ── Cache hit ──
  const cached = ispCache.get(ip);
  if (cached) return cached;

  // ── Try via proxy (each proxy is a different IP origin → no rate limit) ──
  if (agent) {
    try {
      const res = await fetch(
        `http://ip-api.com/json/${ip}?fields=status,country,city,isp,org`,
        { agent, signal: AbortSignal.timeout(ISP_VIA_PROXY_TIMEOUT_MS) },
      );
      const data = await res.json() as IspInfo;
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
 * reachable for HEAD requests but can't tunnel to ip-api.com).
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
    const data = await res.json() as IspInfo;

    // ip-api returns { status: "fail" } for invalid IPs or rate-limit hits
    if (data.status === 'fail') {
      return { status: 'fail', country: '', city: '', isp: 'Unknown', org: '' };
    }

    ispCache.set(ip, data);
    return data;
  });
}

// ── Source Fetching ────────────────────────────────────────────────────────────

/** CDN URL that aggregates several free proxy lists. */
const AGGREGATE_SOURCE_URL =
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt';

/**
 * Fetch, parse, and deduplicate proxies from all configured source URLs.
 *
 * Every `fetch` call is protected by `sourceFetchTimeoutMs` (default 30 s).
 */
export async function fetchProxySources(): Promise<string[]> {
  const fetchOpts = { signal: AbortSignal.timeout(SCANNER_DEFAULTS.sourceFetchTimeoutMs) };

  const [aggregate, ...sources] = await Promise.all([
    fetch(AGGREGATE_SOURCE_URL, fetchOpts).then(r => r.text()),
    ...PROXY_SOURCE_URLS.map(url => fetch(url, fetchOpts).then(r => r.text())),
  ]);

  return normalizeProxySourceEntries([aggregate, ...sources].join('\n'));
}

// ── Shared Proxy Test ──────────────────────────────────────────────────────────

/**
 * Test a single proxy: measure latency, check ISP/geo, and optionally measure
 * download speed.
 *
 * Returns `null` when the proxy is unreachable, unsupported, or excluded by
 * `includeCloud`.
 */
export async function testProxy(options: TestProxyOptions): Promise<ProxyResult | null> {
  const {
    proxyStr,
    isTestMode,
    includeCloud,
    targetUrl,
    pingTimeoutMs,
    speedTestTimeoutMs,
    latencyAttempts,
  } = options;

  let formattedProxy = proxyStr;
  if (!formattedProxy.includes('://')) {
    formattedProxy = `http://${formattedProxy}`;
  }

  const agent = getAgent(formattedProxy);
  if (!agent) return null;

  if (isTestMode) console.log(`⏳ [1/3] Pingando: ${formattedProxy}...`);

  try {
    const latency = await measureProxyLatency(agent, targetUrl, pingTimeoutMs, latencyAttempts);
    if (!latency) return null;

    // ── ISP / Geo ──
    if (isTestMode) console.log(`⏳ [2/3] Checando ISP...`);
    const ip = formattedProxy.split('://')[1].split(':')[0];
    const geoData = await checkISP(ip, agent, isTestMode);
    const ispName = geoData.isp || geoData.org || 'Desconhecido';

    const isCloud = CLOUD_PROVIDERS.some(p =>
      ispName.toLowerCase().includes(p.toLowerCase()) ||
      (geoData.org && geoData.org.toLowerCase().includes(p.toLowerCase())),
    );

    if (!includeCloud && isCloud) return null;

    // ── Speed ──
    let mbps = 0;
    const shouldTestSpeed = options.speedTestCondition
      ? options.speedTestCondition(latency, isCloud)
      : isTestMode || latency.medianPing < 800 || latency.successRate >= 0.67;

    if (shouldTestSpeed) {
      if (isTestMode) console.log(`⏳ [3/3] Medindo Velocidade de Download...`);
      mbps = await measureAdaptiveSpeed(agent, speedTestTimeoutMs);
    }

    return {
      proxy: formattedProxy,
      ping: latency.medianPing,
      p95Ping: latency.p95Ping,
      successRate: latency.successRate,
      mbps,
      isp: ispName,
      country: geoData.country || 'Unknown',
      ...(includeCloud ? { isCloud } : { isResidential: !isCloud }),
    };
  } catch (e) {
    if (isTestMode) console.log(`❌ Erro: ${(e as Error).message}`);
    return null;
  } finally {
    agent.destroy();
  }
}
