export const PROTOCOLS = ['http', 'https', 'socks4', 'socks5'] as const;
export type Protocol = typeof PROTOCOLS[number];

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  http: 'HTTP',
  https: 'HTTPS',
  socks4: 'SOCKS4',
  socks5: 'SOCKS5',
};

export interface ProxySource {
  url: string;
  provider: string; // short tag shown in the TUI (e.g. 'proxifly', 'proxyscrape-v4')
}

export const PROXY_SOURCE_URLS: readonly ProxySource[] = [
  { url: 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt', provider: 'proxifly' },
  { url: 'https://cdn.jsdelivr.net/gh/databay-labs/free-proxy-list@main/updated_proxies.txt', provider: 'databay' },
  { url: 'https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list@main/http.txt', provider: 'vakhov' },
  { url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/all.txt', provider: 'monosans' },
  { url: 'https://raw.githubusercontent.com/TheSpeedX/SOCKS5/master/list.txt', provider: 'speedx' },
  // ── Added 2026-06-24 ──
  // ProxyScrape v4: returns protocol://ip:port per line (mixed socks4/socks5/http).
  { url: 'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=text', provider: 'proxyscrape-v4' },
  // proxifly SOCKS5-only feed (sister to the 'all' feed we already use).
  { url: 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt', provider: 'proxifly-s5' },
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
