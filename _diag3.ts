// Test the EXACT flow from check_proxy.ts main function
import { testProxy } from './proxy-scanner.ts';
import { scoreProxyResult, compareProxyResults } from './proxy-results.ts';
import { normalizeProxySourceEntries } from './proxy-source.ts';
import { SCANNER_DEFAULTS } from './proxy-config.ts';

// Simulate the exact same flow as the wizard/CLI
const cfg = {
  protocols: ['socks5'] as const,
  minScore: 0,
  residentialOnly: false,
  isTestMode: false,
  omniroute: false,
};

const outputFile = cfg.residentialOnly
  ? 'TEST/bons_proxies_residenciais.json'
  : 'bons_proxies.json';

// Step 1: Fetch sources (as done in check_proxy.ts -> loadProxies)
console.log('📋 Fetching sources...');
const raw = await fetch('https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt', {
  signal: AbortSignal.timeout(30000)
});
const text = await raw.text();
const proxiesToTest = normalizeProxySourceEntries(text);
console.log(`📋 Carregados ${proxiesToTest.length} proxies.`);

// Step 2: Filter
const acceptedProtocols = new Set(cfg.protocols);
const concurrency = 50; // Use a reasonable concurrency
const acceptedSet = acceptedProtocols;

const testOne = (proxy) =>
  testProxy({
    proxyStr: proxy,
    isTestMode: false,
    includeCloud: !cfg.residentialOnly,
    acceptedProtocols: acceptedSet,
    probeTimeoutMs: 3000,
  });

// Step 3: Test using workerPool (same as real code)
async function workerPool(items, fn, concurrency) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i]); } catch {}
    }
  }
  const size = Math.min(concurrency, items.length || 1);
  await Promise.allSettled(Array.from({ length: size }, () => worker()));
  return results;
}

console.time('scan');
const rawResults = await workerPool(proxiesToTest, testOne, concurrency);

// Show filtering stats
const total = proxiesToTest.length;
const nullCount = rawResults.filter(r => r === null).length;
const undefinedCount = rawResults.filter(r => r === undefined).length;
const validCount = rawResults.filter(r => r != null).length;

console.log(`\n📊 Estatísticas:`);
console.log(`   Total processados: ${total}`);
console.log(`   Protocolo não aceito (null): ${nullCount}`);
console.log(`   Erros (undefined): ${undefinedCount}`);
console.log(`   Probes realizadas: ${validCount}`);

// Score and filter
const results = rawResults
  .filter((r) => r != null)
  .map(r => scoreProxyResult(r))
  .filter(r => r.score >= cfg.minScore);

results.sort(compareProxyResults);

console.log(`\n✅ Testados ${total} proxies · ${results.length} aprovados (score >= ${cfg.minScore})`);

if (results.length > 0) {
  console.log('\n🏆 TOP 5:');
  results.slice(0, 5).forEach(p =>
    console.log(`📶 ${p.ping}ms | score:${p.score} | ${p.isp || '?'} | ${p.proxy}`)
  );
} else {
  console.log('❌ NENHUM proxy aprovado.');
  // Show debug info
  if (validCount > 0) {
    console.log('\n🔍 Debug: scores dos válidos:');
    const scored = rawResults
      .filter((r) => r != null)
      .map(r => scoreProxyResult(r));
    console.log(scored.map(r => `   ping=${r.ping}ms score=${r.score} isp=${r.isp}`).join('\n'));
  }
}

console.timeEnd('scan');
