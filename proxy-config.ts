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
  // Additional sources for richer pool
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/all.txt',
  'https://raw.githubusercontent.com/TheSpeedX/SOCKS5/master/list.txt',
];

export const CLOUD_PROVIDERS: readonly string[] = [
  'DigitalOcean', 'Amazon', 'Google', 'Microsoft', 'Hetzner',
  'OVH', 'Oracle', 'Linode', 'Alibaba', 'Vultr', 'Choopa',
];

export const SCANNER_DEFAULTS = {
  targetUrl: 'https://www.google.com',
  /** How many proxies to test concurrently in one batch */
  concurrency: 500,
  /** Per-proxy ping + ISP probe timeout */
  pingTimeoutMs: 6_000,
  /** Timeout for fetching remote proxy source lists */
  sourceFetchTimeoutMs: 10_000,
} as const;

export const OPENCODE_ZEN = {
  apiKey: 'sk-0gyaB1nNuNaW1WnS1htFfpqPQF4KsbQgA7lrhL9o6TLGBJWgTwKCbzx95K7pPq7b',
  baseUrl: 'https://opencode.ai/zen/v1',
  model: 'deepseek-v4-flash-free',
} as const;
