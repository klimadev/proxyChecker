import { normalizeProxySourceEntries } from './proxy-source.ts';
import { testProxy } from './proxy-scanner.ts';
import { scoreProxyResult, compareProxyResults } from './proxy-results.ts';

// Test the improved flow
const cfg = { protocols: ['socks5'], minScore: 0, residentialOnly: false };
const acceptedProtocols = new Set(cfg.protocols);
const acceptedSet = acceptedProtocols;

const raw = await fetch('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt', {
  signal: AbortSignal.timeout(15000)
});
const proxies = normalizeProxySourceEntries(await raw.text());
console.log(`📋 Carregados ${proxies.length} proxies.`);

// Protocol breakdown
const protoCount = new Map();
for (const p of proxies) {
  const scheme = (p.split('://')[0] || 'http').toLowerCase();
  protoCount.set(scheme, (protoCount.get(scheme) || 0) + 1);
}
const breakdown = [...protoCount.entries()]
  .sort((a, b) => b[1] - a[1])
  .map(([p, c]) => `${p}:${c}`).join(', ');
const willTest = proxies.filter(p => {
  const s = (p.split('://')[0] || 'http').toLowerCase();
  return acceptedProtocols.has(s);
}).length;
console.log(`📊 Breakdown: ${breakdown}`);
console.log(`🔍 ${willTest} serão testados (filtro: ${cfg.protocols.join(',')})`);

// Quick test of first 10
const testOne = (proxy: string) => testProxy({
  proxyStr: proxy,
  isTestMode: false,
  includeCloud: !cfg.residentialOnly,
  acceptedProtocols: acceptedSet,
  probeTimeoutMs: 3000,
});

const results = await Promise.all(proxies.slice(0, 10).map(p => testOne(p)));
const working = results.filter(r => r != null).length;
console.log(`\n📊 Amostra (10 primeiros): ${working}/10 funcionam`);
