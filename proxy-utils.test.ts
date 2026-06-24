import assert from 'node:assert/strict';
import test from 'node:test';

// ── Module imports ──────────────────────────────────────────────────────────
import { normalizeProxyEntry, normalizeProxySourceEntries } from './proxy-source.js';
import type { ProxyResult } from './proxy-results.js';
import { createConnector, testProxy, classifyCloud, type IspInfo } from './proxy-scanner.js';
import { type ProxyFetch } from './proxy-probe.js';
import { PROTOCOLS, CLOUD_PROVIDERS, SCANNER_DEFAULTS } from './proxy-config.js';

// ═════════════════════════════════════════════════════════════════════════════
// 🏢 proxy-config.ts — Constants & helpers
// ═════════════════════════════════════════════════════════════════════════════

test('PROTOCOLS exports expected list', () => {
  assert.deepEqual(PROTOCOLS, ['http', 'https', 'socks4', 'socks5']);
});

test('CLOUD_PROVIDERS has well-known names', () => {
  assert(CLOUD_PROVIDERS.includes('DigitalOcean'));
  assert(CLOUD_PROVIDERS.includes('Amazon'));
  assert(CLOUD_PROVIDERS.includes('Google'));
});

test('SCANNER_DEFAULTS has expected defaults', () => {
  assert.equal(SCANNER_DEFAULTS.concurrency, 500);
  assert.equal(SCANNER_DEFAULTS.pingTimeoutMs, 6000);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🧱 proxy-source.ts — Parse & normalize proxy list entries
// ═════════════════════════════════════════════════════════════════════════════

test('normalizeProxyEntry strips whitespace and adds http:// for bare host:port', () => {
  assert.equal(normalizeProxyEntry(' 192.168.0.1:8080 '), 'http://192.168.0.1:8080');
});

test('normalizeProxyEntry preserves existing http scheme', () => {
  assert.equal(normalizeProxyEntry('http://10.0.0.1:3128'), 'http://10.0.0.1:3128');
});

test('normalizeProxyEntry preserves existing https scheme (lowercases)', () => {
  assert.equal(normalizeProxyEntry('HTTPS://Example.com:443'), 'https://Example.com:443');
});

test('normalizeProxyEntry preserves socks5 scheme', () => {
  assert.equal(normalizeProxyEntry('socks5://203.0.113.10:1080'), 'socks5://203.0.113.10:1080');
});

test('normalizeProxyEntry handles socks5:host:port (single-colon format)', () => {
  assert.equal(normalizeProxyEntry('socks5:203.0.113.11:1080'), 'socks5://203.0.113.11:1080');
});

test('normalizeProxyEntry handles http:host:port (single-colon format)', () => {
  assert.equal(normalizeProxyEntry('http:10.0.0.1:8080'), 'http://10.0.0.1:8080');
});

test('normalizeProxyEntry returns null for empty string', () => {
  assert.equal(normalizeProxyEntry(''), null);
});

test('normalizeProxyEntry returns null for whitespace-only string', () => {
  assert.equal(normalizeProxyEntry('   '), null);
});

test('normalizeProxyEntry returns null for line comment starting with #', () => {
  assert.equal(normalizeProxyEntry('# comment'), null);
});

test('normalizeProxyEntry returns null for line comment starting with //', () => {
  assert.equal(normalizeProxyEntry('// comment'), null);
});

test('normalizeProxyEntry returns null for line comment with leading whitespace', () => {
  assert.equal(normalizeProxyEntry('  # comment'), null);
});

test('normalizeProxySourceEntries deduplicates same URL', () => {
  const result = normalizeProxySourceEntries('192.168.0.1:8080\n192.168.0.1:8080');
  assert.deepEqual(result, ['http://192.168.0.1:8080']);
});

test('normalizeProxySourceEntries skips comments and empty lines', () => {
  const result = normalizeProxySourceEntries('# header\n\n192.168.0.1:8080\n// legacy');
  assert.deepEqual(result, ['http://192.168.0.1:8080']);
});

test('normalizeProxySourceEntries handles comma-separated entries', () => {
  const result = normalizeProxySourceEntries('192.168.0.1:8080,10.0.0.1:3128');
  assert.deepEqual(result, ['http://192.168.0.1:8080', 'http://10.0.0.1:3128']);
});

test('normalizeProxySourceEntries handles mixed protocols', () => {
  const result = normalizeProxySourceEntries('http://a.com:80\nsocks5://b.com:1080\nhttps://c.com:443');
  assert.deepEqual(result, ['http://a.com:80', 'socks5://b.com:1080', 'https://c.com:443']);
});

test('normalizeProxySourceEntries returns empty array for no valid entries', () => {
  assert.deepEqual(normalizeProxySourceEntries(''), []);
  assert.deepEqual(normalizeProxySourceEntries('# only\n// comments'), []);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🔌 proxy-scanner.ts — classifyCloud
// ═════════════════════════════════════════════════════════════════════════════

test('classifyCloud returns true for known cloud ISP', () => {
  const geoData: IspInfo = { status: 'ok', country: 'US', city: '', isp: 'Amazon AWS', org: '' };
  assert.equal(classifyCloud(geoData), true);
});

test('classifyCloud returns false for residential ISP', () => {
  const geoData: IspInfo = { status: 'ok', country: 'BR', city: '', isp: 'Claro', org: '' };
  assert.equal(classifyCloud(geoData), false);
});

test('classifyCloud returns false when status is fail', () => {
  const geoData: IspInfo = { status: 'fail', country: '', city: '', isp: '', org: '' };
  assert.equal(classifyCloud(geoData), false);
});

test('classifyCloud returns true for Hetzner', () => {
  const geoData: IspInfo = { status: 'ok', country: 'DE', city: '', isp: 'Hetzner Online', org: '' };
  assert.equal(classifyCloud(geoData), true);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🔌 proxy-scanner.ts — createConnector
// ═════════════════════════════════════════════════════════════════════════════

test('createConnector returns null for invalid protocol', () => {
  assert.equal(createConnector('ftp://1.2.3.4:21'), null);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🔌 proxy-scanner.ts — checkISP
// ═════════════════════════════════════════════════════════════════════════════

test('checkISP uses provided fetch function for IP lookup', async () => {
  const mockFetch: ProxyFetch = async (url) => {
    assert.match(url.toString(), /ip-api\.com/);
    return new Response(JSON.stringify({
      status: 'success', country: 'US', city: 'NY',
      isp: 'Mock ISP', org: 'Mock Org',
    }), { status: 200 });
  };
  // Use dynamic import to avoid hoisting issues with the mock
  const { checkISP } = await import('./proxy-scanner.js');
  const result = await checkISP('99.99.99.99', mockFetch, true);
  assert.equal(result.status, 'success');
  assert.equal(typeof result.isp, 'string');
});
