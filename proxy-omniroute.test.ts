import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOmniRouteBulk, formatAsOmniRouteBulk } from './proxy-omniroute.js';

// ═════════════════════════════════════════════════════════════════════════════
// 📦 proxy-omniroute.ts — parseOmniRouteBulk (import format)
// ═════════════════════════════════════════════════════════════════════════════

test('parseOmniRouteBulk parses SOCKS5 entry with username and password', () => {
  const input = 'proxy-us|138.99.147.218|50101|myuser|mypass|socks5|US-East|active|US proxy';
  const result = parseOmniRouteBulk(input);
  assert.equal(result.length, 1);
  assert.equal(result[0], 'socks5://myuser:mypass@138.99.147.218:50101');
});

test('parseOmniRouteBulk parses HTTP entry without auth', () => {
  const input = 'http-proxy|10.0.0.50|8080|||http||active|Internal';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'http://10.0.0.50:8080');
});

test('parseOmniRouteBulk parses HTTPS with auth and encodes credentials', () => {
  const input = 'secure|proxy.example.com|443|admin|secret123|https|US|active';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'https://admin:secret123@proxy.example.com:443');
});

test('parseOmniRouteBulk defaults to socks5 when type field is empty', () => {
  const input = 'proxy-eu|200.234.177.62|50101|||socks5|EU-West';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'socks5://200.234.177.62:50101');
});

test('parseOmniRouteBulk defaults to socks5 when type field is missing entirely', () => {
  const input = 'proxy-eu|200.234.177.62|50101';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'socks5://200.234.177.62:50101');
});

test('parseOmniRouteBulk skips line with fewer than 3 parts', () => {
  const input = 'incomplete|host';
  const result = parseOmniRouteBulk(input);
  assert.deepEqual(result, []);
});

test('parseOmniRouteBulk skips line with empty host', () => {
  const input = 'x||8080|||http';
  const result = parseOmniRouteBulk(input);
  assert.deepEqual(result, []);
});

test('parseOmniRouteBulk skips line with non-numeric port', () => {
  const input = 'x|host|badport|||http';
  const result = parseOmniRouteBulk(input);
  assert.deepEqual(result, []);
});

test('parseOmniRouteBulk skips comment lines starting with #', () => {
  const input = '# this is a comment\nvalid|1.2.3.4|3128|||http';
  const result = parseOmniRouteBulk(input);
  assert.equal(result.length, 1);
  assert.equal(result[0], 'http://1.2.3.4:3128');
});

test('parseOmniRouteBulk returns empty array for empty string', () => {
  const result = parseOmniRouteBulk('');
  assert.deepEqual(result, []);
});

test('parseOmniRouteBulk returns empty array for whitespace-only string', () => {
  const result = parseOmniRouteBulk('   \n  \n  ');
  assert.deepEqual(result, []);
});

test('parseOmniRouteBulk handles CRLF line endings', () => {
  const input = 'a|1.2.3.4|3128|||http\r\nb|5.6.7.8|8080|||socks5';
  const result = parseOmniRouteBulk(input);
  assert.equal(result.length, 2);
});

test('parseOmniRouteBulk handles mixed entries — valid and invalid', () => {
  const input = [
    'good|1.2.3.4|3128|||http',
    'bad|host|abc|||http',
    '# comment',
    'also-good|5.6.7.8|9090|||socks5',
    '',
    'short|only',
  ].join('\n');
  const result = parseOmniRouteBulk(input);
  assert.equal(result.length, 2);
  assert.equal(result[0], 'http://1.2.3.4:3128');
  assert.equal(result[1], 'socks5://5.6.7.8:9090');
});

test('parseOmniRouteBulk handles socks4 type', () => {
  const input = 'x|1.2.3.4|1080|||socks4';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'socks4://1.2.3.4:1080');
});

test('parseOmniRouteBulk normalizes type to lowercase', () => {
  const input = 'x|1.2.3.4|80|||HTTP';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'http://1.2.3.4:80');
});

test('parseOmniRouteBulk handles username without password', () => {
  const input = 'x|1.2.3.4|1080|user||socks5';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'socks5://user@1.2.3.4:1080');
});

test('parseOmniRouteBulk encodes special chars in username', () => {
  const input = 'x|1.2.3.4|1080|user name|pass word|socks5';
  const result = parseOmniRouteBulk(input);
  assert.equal(result[0], 'socks5://user%20name:pass%20word@1.2.3.4:1080');
});

test('parseOmniRouteBulk ignores extra fields beyond NOTES', () => {
  const input = 'x|1.2.3.4|3128|||http|US|active|note|extra1|extra2';
  const result = parseOmniRouteBulk(input);
  assert.equal(result.length, 1);
});

// ═════════════════════════════════════════════════════════════════════════════
// 📦 proxy-omniroute.ts — formatAsOmniRouteBulk (export format)
// ═════════════════════════════════════════════════════════════════════════════

test('formatAsOmniRouteBulk emits header lines', () => {
  const result = formatAsOmniRouteBulk([]);
  assert(result.startsWith('# Proxy Bulk Import'));
  assert(result.includes('# Format:'));
  assert(result.includes('# Generated:'));
  assert(result.includes('# Total proxies: 0'));
});

test('formatAsOmniRouteBulk formats HTTP proxy correctly', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'http://1.2.3.4:8080', ping: 100, p95Ping: 150, successRate: 1, mbps: 10, isp: 'MyISP', country: 'US', score: 85 },
  ]);
  const line = result.split('\n').find(l => l.includes('1.2.3.4'))!;
  assert(line.includes('proxy-1'));
  assert(line.includes('1.2.3.4'));
  assert(line.includes('8080'));
  assert(line.includes('http'));
  assert(line.includes('US'));
  assert(line.includes('active'));
});

test('formatAsOmniRouteBulk formats SOCKS5 with auth', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'socks5://user:pass@5.6.7.8:1080', ping: 200, p95Ping: 250, successRate: 0.9, mbps: 5, isp: 'ISP2', country: 'DE', score: 70 },
  ]);
  const line = result.split('\n').find(l => l.includes('5.6.7.8'))!;
  assert(line.includes('user'));
  assert(line.includes('pass'));
  assert(line.includes('socks5'));
});

test('formatAsOmniRouteBulk includes score and ping in notes', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'http://1.2.3.4:8080', ping: 100, p95Ping: 150, successRate: 1, mbps: 10, isp: 'MyISP', country: 'US', score: 85 },
  ]);
  const line = result.split('\n').find(l => l.includes('1.2.3.4'))!;
  assert(line.includes('score:85'));
  assert(line.includes('100ms'));
  assert(line.includes('10mbps'));
  assert(line.includes('isp:MyISP'));
});

test('formatAsOmniRouteBulk handles empty country', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'http://1.2.3.4:8080', ping: 100, p95Ping: 150, successRate: 1, mbps: 10, isp: 'MyISP', country: '', score: 85 },
  ]);
  const line = result.split('\n').find(l => l.includes('1.2.3.4'))!;
  // Empty country → empty region field → double pipe before active
  assert(line.includes('http||active'));
});

test('formatAsOmniRouteBulk handles proxy without country', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'http://1.2.3.4:80', ping: 50, mbps: 0, isp: 'FastISP', country: 'Unknown', score: 99 },
  ]);
  const line = result.split('\n').find(l => l.includes('1.2.3.4'))!;
  assert(line.includes('FastISP'));
  assert(line.includes('50ms'));    // ping is 50
  assert(line.includes('score:99')); // score is 99
});

test('formatAsOmniRouteBulk produces lines with correct field count', () => {
  const result = formatAsOmniRouteBulk([
    { proxy: 'http://a:80', ping: 100, mbps: 1, isp: 'X', country: 'US', score: 90 },
  ]);
  const lines = result.split('\n').filter(l => !l.startsWith('#') && l.length > 0);
  assert.equal(lines.length, 1);
  // 9 pipe-separated fields
  assert.equal(lines[0].split('|').length, 9);
});

test('formatAsOmniRouteBulk handles multiple proxies', () => {
  const results = [
    { proxy: 'http://a:80', ping: 100, mbps: 1, isp: 'X', country: 'US', score: 90 },
    { proxy: 'socks5://b:1080', ping: 200, mbps: 2, isp: 'Y', country: 'DE', score: 80 },
    { proxy: 'https://c:443', ping: 50, mbps: 5, isp: 'Z', country: 'JP', score: 99 },
  ];
  const result = formatAsOmniRouteBulk(results);
  const lines = result.split('\n').filter(l => !l.startsWith('#') && l.length > 0);
  assert.equal(lines.length, 3);
  assert(lines[0].includes('proxy-1'));
  assert(lines[1].includes('proxy-2'));
  assert(lines[2].includes('proxy-3'));
});

test('formatAsOmniRouteBulk increments proxy-N index correctly', () => {
  const results = [
    { proxy: 'http://a:80', ping: 100, mbps: 0, isp: 'X', country: '', score: 50 },
    { proxy: 'http://b:80', ping: 100, mbps: 0, isp: 'X', country: '', score: 50 },
  ];
  const result = formatAsOmniRouteBulk(results);
  const lines = result.split('\n').filter(l => !l.startsWith('#') && l.length > 0);
  assert(lines[0].startsWith('proxy-1|'));
  assert(lines[1].startsWith('proxy-2|'));
});
