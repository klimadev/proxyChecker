/**
 * A fetch-compatible function that routes through a proxy connector.
 *
 * Wraps native `fetch()` but bakes in the proxy's `agent` or `dispatcher`
 * so callers don't need to know the transport details.
 */
export type ProxyFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Result of a single combined probe through a proxy (connectivity + ISP via ip-api). */
export interface IpApiProbeResult {
  ok: boolean;
  ip: string;
  ping: number;
  isp?: string;
  org?: string;
  country?: string;
  city?: string;
  error?: string;
}

/**
 * Combined connectivity + latency + ISP probe.
 *
 * Fetches ip-api.com **through the proxy** — one request returns IP, ping,
 * ISP, org, country, city. Replaces the old two-step (ipify + checkISP).
 *
 * This cuts 1 full RTT per proxy (∼50% less network wait).
 *
 * Falls back when:
 * - SOCKS proxies can't tunnel HTTP → `ok: false`
 * - Request times out → `ok: false`
 */
export async function probeViaIpApi(
  proxyFetch: ProxyFetch,
  timeoutMs = 5_000,
): Promise<IpApiProbeResult> {
  try {
    const startedAt = performance.now();

    const response = await proxyFetch(
      'http://ip-api.com/json/?fields=status,query,isp,org,country,city',
      { signal: AbortSignal.timeout(timeoutMs) },
    );

    if (response.status !== 200) {
      return { ok: false, ip: '', ping: 0, error: `HTTP ${response.status}` };
    }

    const data = (await response.json()) as Record<string, string>;

    if (data.status === 'fail' || !data.query) {
      return { ok: false, ip: '', ping: 0, error: 'ip-api fail' };
    }

    const ping = Math.round(performance.now() - startedAt);
    return {
      ok: true,
      ip: data.query,
      ping,
      isp: data.isp || 'Unknown',
      org: data.org || '',
      country: data.country || 'Unknown',
      city: data.city || '',
    };
  } catch (e) {
    return { ok: false, ip: '', ping: 0, error: (e as Error).message };
  }
}

/**
 * Fallback connectivity-only probe via ipify (HTTPS).
 *
 * Used when ip-api fails (e.g. SOCKS proxies that only tunnel HTTPS).
 * Returns IP + ping without ISP data.
 */
export async function probeViaIpify(
  proxyFetch: ProxyFetch,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; ip: string; ping: number; error?: string }> {
  try {
    const startedAt = performance.now();

    const response = await proxyFetch('https://api64.ipify.org?format=json', {
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status !== 200) {
      return { ok: false, ip: '', ping: 0, error: `HTTP ${response.status}` };
    }

    const text = await response.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { ok: false, ip: '', ping: 0, error: 'Resposta não é JSON válido' };
    }

    if (!data.ip || typeof data.ip !== 'string') {
      return { ok: false, ip: '', ping: 0, error: 'JSON sem campo ip' };
    }

    const ping = Math.round(performance.now() - startedAt);
    return { ok: true, ip: data.ip, ping };
  } catch (e) {
    return { ok: false, ip: '', ping: 0, error: (e as Error).message };
  }
}
