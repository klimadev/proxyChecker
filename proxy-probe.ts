/**
 * A fetch-compatible function that routes through a proxy connector.
 *
 * Wraps native `fetch()` but bakes in the proxy's `agent` or `dispatcher`
 * so callers don't need to know the transport details.
 */
export type ProxyFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Result of a single ipify-based connectivity + latency probe through a proxy. */
export interface IpifyProbeResult {
  ok: boolean;
  ip: string;
  ping: number;
  error?: string;
}

/**
 * Unified connectivity + latency probe.
 *
 * Calls `proxyFetch` (a pre-configured fetch wrapper that routes through
 * the targeted proxy) and parses the ipify JSON response.
 *
 * Returns a normalised result with ok/ip/ping, or ok=false + error string
 * for any failure (network error, timeout, bad JSON, etc.).
 */
export async function probeViaIpify(
  proxyFetch: ProxyFetch,
  timeoutMs = 5_000,
): Promise<IpifyProbeResult> {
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
