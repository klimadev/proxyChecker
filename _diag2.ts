import { testProxy } from './proxy-scanner.ts';
import { scoreProxyResult } from './proxy-results.ts';
import { normalizeProxySourceEntries } from './proxy-source.ts';

// Fetch source list
console.log('Fetching source list...');
const raw = await fetch('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt', {
  signal: AbortSignal.timeout(15000)
});
const text = await raw.text();
const all = normalizeProxySourceEntries(text);
const socks5 = all.filter(p => p.startsWith('socks5'));
console.log(`Total: ${all.length}, SOCKS5: ${socks5.length}`);

// Test first 10 in parallel (simulating scanner)
console.log('\nTesting first 10 SOCKS5 proxies (parallel, like scanner):');
const results = await Promise.all(socks5.slice(0, 10).map(async (proxy, i) => {
  const result = await testProxy({
    proxyStr: proxy,
    isTestMode: false,
    includeCloud: true,
    acceptedProtocols: new Set(['socks5']),
    probeTimeoutMs: 3000,
  });
  if (result) {
    const scored = scoreProxyResult(result);
    return `#${i+1} ✅ ${proxy.split('://')[1]} ping=${result.ping}ms score=${scored.score}`;
  }
  return `#${i+1} ❌ ${proxy.split('://')[1]}`;
}));

console.log(results.join('\n'));

const working = results.filter(r => r.includes('✅')).length;
console.log(`\n${working}/10 proxies funcionando`);
