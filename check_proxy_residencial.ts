import pLimit from 'p-limit';
import { SCANNER_DEFAULTS } from './proxy-config.js';
import { testProxy, fetchProxySources, loadISPCache, saveISPCache, sortProxiesByHistory } from './proxy-scanner.js';
import { persistProxyResults, readProxyResults } from './proxy-storage.js';
import { scoreProxyResult, type ProxyResult } from './proxy-results.js';

// ── Config ──
const OUTPUT_FILE = 'TEST/bons_proxies_residenciais.json';
const TEST_TARGET_PROXY = 'http://179.96.28.58:80';

const args = process.argv.slice(2);
const IS_TEST_MODE = args.includes('--test');

// ── Main ──
async function main() {
  console.log(IS_TEST_MODE ? '🧪 MODO DE TESTE ÚNICO' : '🌍 MODO SCAN GLOBAL PARA PROXIES RESIDENCIAIS');

  // ── Load ISP cache from disk (enables history-based prioritisation) ──
  await loadISPCache();

  const proxiesToTest: string[] = IS_TEST_MODE
    ? [TEST_TARGET_PROXY]
    : await loadProxies();

  if (!proxiesToTest.length && !IS_TEST_MODE) return;

  // ── Prioritise: test historically good ISPs first ──
  let orderedProxies = proxiesToTest;
  if (!IS_TEST_MODE) {
    try {
      const history = await readProxyResults(OUTPUT_FILE);
      orderedProxies = sortProxiesByHistory(proxiesToTest, history);
    } catch {
      // No history yet → keep original order.
    }
  }

  const limit = pLimit(IS_TEST_MODE ? 1 : SCANNER_DEFAULTS.concurrency);
  const results: ProxyResult[] = [];

  const tasks = proxiesToTest.map(proxy =>
    limit(async () => {
      const result = await testProxy({
        proxyStr: proxy,
        isTestMode: IS_TEST_MODE,
        includeCloud: false, // ← residential-only filter
        targetUrl: SCANNER_DEFAULTS.targetUrl,
        pingTimeoutMs: SCANNER_DEFAULTS.pingTimeoutMs,
        speedTestTimeoutMs: SCANNER_DEFAULTS.speedTestTimeoutMs,
        latencyAttempts: SCANNER_DEFAULTS.latencyAttempts,
      });

      if (result) {
        const scored = scoreProxyResult(result);
        results.push(scored);

        const speedLabel = scored.mbps > 0 ? `| 🚀 ${scored.mbps} Mbps` : '';

        if (IS_TEST_MODE) {
          console.log('\n🎉 RELATÓRIO FINAL:');
          console.log(`   Ping:    ${scored.ping}ms`);
          console.log(`   P95:     ${(scored.p95Ping ?? 0)}ms`);
          console.log(`   Rate:    ${(((scored.successRate ?? 0) * 100)).toFixed(0)}%`);
          console.log(`   Speed:   ${scored.mbps} Mbps`);
          console.log(`   Score:   ${scored.score}`);
          console.log(`   Type:    RESIDENCIAL`);
          console.log(`   ISP:     ${scored.isp} (${scored.country})`);
          console.log(`   Proxy:   ${scored.proxy}\n`);
        } else if (scored.mbps > 1 || scored.ping < 1000) {
          console.log(`[${scored.ping}ms|score:${scored.score}] 🏠 ${scored.proxy} | ${scored.isp} ${speedLabel}`);
        }
      }
    }),
  );

  await Promise.all(tasks);

  if (IS_TEST_MODE) {
    console.log(
      results.length === 0
        ? '\n⚠️  Modo de teste concluído sem proxy válido; o alvo de teste pode estar indisponível.'
        : `\n✅ Modo de teste concluído com ${results.length} resultado(s).`,
    );
    await saveISPCache();
    return;
  }

  if (results.length > 0) {
    const saved = await persistProxyResults(OUTPUT_FILE, results);

    console.log('\n\n🏆 TOP 5 CAMPEÕES RESIDENCIAIS:');
    saved.slice(0, 5).forEach(p =>
      console.log(`🚀 ${p.mbps} Mbps | 📶 ${p.ping}ms | score:${p.score} | ${p.isp} | ${p.proxy}`),
    );

    console.log(`\n💾 Lista salva em '${OUTPUT_FILE}' com ${saved.length} proxies residenciais.`);
  }

  // ── Persist ISP cache for next run ──
  await saveISPCache();
}

/** Fetch proxy lists from CDN sources with error handling. */
async function loadProxies(): Promise<string[]> {
  try {
    const proxies = await fetchProxySources();
    console.log(`📋 Carregados ${proxies.length} proxies.`);
    return proxies;
  } catch (e) {
    console.error(`❌ Erro ao carregar listas de proxies: ${(e as Error).message}`);
    return [];
  }
}

main();
