import type { ScoredProxyResult } from './proxy-results.js';

/**
 * Parse OmniRoute bulk-import text into proxy URLs.
 *
 * Format: `NAME|HOST|PORT|USERNAME|PASSWORD|TYPE|REGION|STATUS|NOTES`
 * - Lines starting with `#` are ignored.
 * - TYPE defaults to `socks5` when omitted.
 * - Returns proxy URLs like `http://host:port`, `socks5://host:port`,
 *   or `socks5://user:pass@host:port` when auth is present.
 */
export function parseOmniRouteBulk(text: string): string[] {
  const proxies: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const parts = trimmed.split('|');
    if (parts.length < 3) continue;

    const [, host, port, username, password, rawType] = parts;

    if (!host || !port || !/^\d+$/.test(port)) continue;

    const type = (rawType || 'socks5').trim().toLowerCase();
    // Map OmniRoute types to our proxy URL schemes
    const scheme = type === 'socks5' ? 'socks5'
      : type === 'socks4' ? 'socks4'
      : type === 'https' ? 'https'
      : type === 'http' ? 'http'
      : 'socks5'; // default

    let proxyUrl = `${scheme}://`;
    if (username && password) {
      proxyUrl += `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`;
    } else if (username) {
      proxyUrl += `${encodeURIComponent(username)}@`;
    }
    proxyUrl += `${host}:${port}`;

    proxies.push(proxyUrl);
  }

  return proxies;
}

/**
 * Format scored proxy results into OmniRoute bulk-import format.
 *
 * Output lines: `NAME|HOST|PORT|USERNAME|PASSWORD|TYPE|REGION|STATUS|NOTES`
 */
export function formatAsOmniRouteBulk(results: ScoredProxyResult[]): string {
  const lines: string[] = [
    '# Proxy Bulk Import',
    '# Format: NAME|HOST|PORT|USERNAME|PASSWORD|TYPE|REGION|STATUS|NOTES',
    `# Generated: ${new Date().toISOString()}`,
    `# Total proxies: ${results.length}`,
    '#',
  ];

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const url = new URL(r.proxy);

    const name = `proxy-${i + 1}`;
    const host = url.hostname;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const username = url.username ? decodeURIComponent(url.username) : '';
    const password = url.password ? decodeURIComponent(url.password) : '';
    const type = url.protocol.replace(':', '');
    const region = r.country || '';
    const status = 'active';
    const notes = [
      r.score !== undefined ? `score:${r.score}` : '',
      r.ping !== undefined ? `${r.ping}ms` : '',
      r.mbps !== undefined ? `${r.mbps}mbps` : '',
      r.isp ? `isp:${r.isp}` : '',
    ].filter(Boolean).join(', ');

    const authPart = `${username}|${password}`;
    lines.push(`${name}|${host}|${port}|${authPart}|${type}|${region}|${status}|${notes}`);
  }

  return lines.join('\n');
}
