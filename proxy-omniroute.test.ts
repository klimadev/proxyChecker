import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOmniRouteBulk, formatAsOmniRouteBulk } from './proxy-omniroute.ts';

const SAMPLE_IMPORT = `# Proxy Bulk Import
# Format: NAME|HOST|PORT|USERNAME|PASSWORD|TYPE|REGION|STATUS|NOTES
proxy-us|138.99.147.218|50101|myuser|mypass|socks5|US-East|active|US proxy
http-proxy|10.0.0.50|8080|||http||active|Internal
https-proxy|proxy.example.com|443|admin|secret123|https|US|active
proxy-eu|200.234.177.62|50101|||socks5|EU-West
skip|abc|badport|||http
`;

test('parseOmniRouteBulk parses valid entries and skips invalid', () => {
  const parsed = parseOmniRouteBulk(SAMPLE_IMPORT);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0], 'socks5://myuser:mypass@138.99.147.218:50101');
  assert.equal(parsed[1], 'http://10.0.0.50:8080');
  assert.equal(parsed[2], 'https://admin:secret123@proxy.example.com:443');
  assert.equal(parsed[3], 'socks5://200.234.177.62:50101');
});

test('parseOmniRouteBulk handles empty input', () => {
  assert.deepEqual(parseOmniRouteBulk(''), []);
  assert.deepEqual(parseOmniRouteBulk('# only comments'), []);
});

test('formatAsOmniRouteBulk produces correct output format', () => {
  const results = [
    { proxy: 'http://1.2.3.4:8080', ping: 100, p95Ping: 150, successRate: 1, mbps: 10, isp: 'ISP1', country: 'US', score: 85 },
    { proxy: 'socks5://5.6.7.8:1080', ping: 200, p95Ping: 250, successRate: 0.9, mbps: 5, isp: 'ISP2', country: 'DE', score: 70 },
  ];

  const output = formatAsOmniRouteBulk(results);
  const lines = output.split('\n').filter(l => l.length > 0 && !l.startsWith('#'));

  assert.equal(lines.length, 2);
  assert(lines[0].includes('1.2.3.4'));
  assert(lines[0].includes('8080'));
  assert(lines[0].includes('http'));
  assert(lines[1].includes('5.6.7.8'));
  assert(lines[1].includes('1080'));
  assert(lines[1].includes('socks5'));
});
