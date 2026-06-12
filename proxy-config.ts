export const PROTOCOLS = ['http', 'https', 'socks4', 'socks5'] as const;
export type Protocol = typeof PROTOCOLS[number];

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  http: 'HTTP',
  https: 'HTTPS',
  socks4: 'SOCKS4',
  socks5: 'SOCKS5',
};

export const PROXY_SOURCE_URLS = [
  'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt',
  'https://cdn.jsdelivr.net/gh/databay-labs/free-proxy-list@main/updated_proxies.txt',
  'https://cdn.jsdelivr.net/gh/gfpcom/free-proxy-list@main/list.txt',
  'https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list@main/http.txt',
];

export const SPEED_TEST_SAMPLE_SIZES = [250_000, 1_000_000] as const;

export const CLOUD_PROVIDERS: readonly string[] = [
  'DigitalOcean', 'Amazon', 'Google', 'Microsoft', 'Hetzner',
  'OVH', 'Oracle', 'Linode', 'Alibaba', 'Vultr', 'Choopa',
];

/** File path for the persistent ISP lookup cache (IP → IspInfo). */
export const ISP_CACHE_FILE = 'isp_cache.json';

/** Shared defaults for scanner operations (target, timeouts, concurrency). */
export const SCANNER_DEFAULTS = {
  targetUrl: 'https://www.google.com',
  concurrency: 200,
  pingTimeoutMs: 3000,
  speedTestTimeoutMs: 10_000,
  latencyAttempts: 3,
  sourceFetchTimeoutMs: 30_000,
} as const;

export function buildSpeedTestUrl(bytes: number): string {
  return `https://speed.cloudflare.com/__down?bytes=${bytes}`;
}
