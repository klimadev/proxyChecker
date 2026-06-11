import pLimit from 'p-limit';
import { readFile } from 'node:fs/promises';
import { SCANNER_DEFAULTS } from './proxy-config.js';
import { parseCliArgs } from './proxy-cli.js';
import { runWizard } from './proxy-wizard.js';
import { testProxy, fetchProxySources, loadISPCache, saveISPCache, sortProxiesByHistory } from './proxy-scanner.js';
import { persistProxyResults, readProxyResults } from './proxy-storage.js';
import { scoreProxyResult, type ProxyResult } from './proxy-results.js';
import { parseOmniRouteBulk, formatAsOmniRouteBulk } from './proxy-omniroute.js';

// ── Config ──
const TEST_TARGET_PROXY = 'socks5://104.248.197.67:1080';

const args = process.argv.slice(2);

// ── Main ──
async function main() {
  const cli = parseCliArgs(args);

  // ── Wizard (only when no CLI flags are given) ──
  const cfg = cli.isInteractive
    ? { ...cli, ...(await runWizard()) }
    : cli;

  const outputFile = cfg.residentialOnly
    ? 'TEST/bons_proxies_residenciais.json'
    : 'bons_proxies.json';

  console.log(cfg.isTestMode ? '🧪 MODO DE TESTE ÚNICO' : '🌍 MODO SCAN GLOBAL');

  if (!cfg.isTestMode) {
    const protocolInfo = cfg.protocols.join(', ');
    const scoreInfo = cfg.minScore > 0 ? `, score >= ${cfg.minScore}` : '';
    const resInfo = cfg.residentialOnly ? ', apenas residenciais' : '';
    const omniInfo = cfg.omniroute ? ', com OmniRoute' : '';
    console.log(`📋 Filtros: ${protocolInfo}${scoreInfo}${resInfo}${omniInfo}`);
  }

  // ── Load ISP cache from disk ──
  await loadISPCache();

  const proxiesToTest: string[] = cfg.isTestMode
    ? [TEST_TARGET_PROXY]
    : await loadProxies(cfg.omnirouteImport);

  if (!proxiesToTest.length && !cfg.isTestMode) return;

  // ── Prioritise: test historically good ISPs first ──
  let orderedProxies = proxiesToTest;
  if (!cfg.isTestMode) {
    try {
      const history = await readProxyResults(outputFile);
      orderedProxies = sortProxiesByHistory(proxiesToTest, history);
    } catch {
      // No history yet → keep original order.
    }
  }

  const acceptedProtocols = new Set(cfg.protocols);
  const limit = pLimit(cfg.isTestMode ? 1 : SCANNER_DEFAULTS.concurrency);
  const results: ProxyResult[] = [];

  const tasks = orderedProxies.map(proxy =>
    limit(async () => {
      const result = await testProxy({
        proxyStr: proxy,
        isTestMode: cfg.isTestMode,
        includeCloud: !cfg.residentialOnly,
        acceptedProtocols,
        targetUrl: SCANNER_DEFAULTS.targetUrl,
        pingTimeoutMs: SCANNER_DEFAULTS.pingTimeoutMs,
        speedTestTimeoutMs: SCANNER_DEFAULTS.speedTestTimeoutMs,
        latencyAttempts: SCANNER_DEFAULTS.latencyAttempts,
        // Test speed for all cloud proxies; for residential only if ping or success rate is good.
        speedTestCondition: (latency, isCloud) =>
          isCloud || latency.medianPing < 800 || latency.successRate >= 0.67,
      });

      if (result) {
        const scored = scoreProxyResult(result);

        // ── Score filter (skip proxies below minimum score) ──
        if (scored.score < cfg.minScore) return;

        results.push(scored);

        const icon = scored.isCloud ? '💎' : '🟢';
        const speedLabel = scored.mbps > 0 ? `| 🚀 ${scored.mbps} Mbps` : '';

        if (cfg.isTestMode) {
          console.log('\n🎉 RELATÓRIO FINAL:');
          console.log(`   Ping:    ${scored.ping}ms`);
          console.log(`   P95:     ${(scored.p95Ping ?? 0)}ms`);
          console.log(`   Rate:    ${(((scored.successRate ?? 0) * 100)).toFixed(0)}%`);
          console.log(`   Speed:   ${scored.mbps} Mbps`);
          console.log(`   Score:   ${scored.score}`);
          console.log(`   Type:    ${scored.isCloud ? 'DATACENTER (Cloud)' : 'RESIDENCIAL'}`);
          console.log(`   ISP:     ${scored.isp} (${scored.country})`);
          console.log(`   Proxy:   ${scored.proxy}\n`);
        } else if (scored.isCloud || scored.mbps > 5) {
          console.log(`[${scored.ping}ms|score:${scored.score}] ${icon} ${scored.proxy} | ${scored.isp} ${speedLabel}`);
        }
      }
    }),
  );

  await Promise.all(tasks);

  if (cfg.isTestMode) {
    console.log(
      results.length === 0
        ? '\n⚠️  Modo de teste concluído sem proxy válido.'
        : `\n✅ Modo de teste concluído com ${results.length} resultado(s).`,
    );
    await saveISPCache();
    return;
  }

  if (results.length > 0) {
    const saved = await persistProxyResults(outputFile, results);

    console.log('\n\n🏆 TOP 5 CAMPEÕES:');
    saved.slice(0, 5).forEach(p =>
      console.log(`🚀 ${p.mbps} Mbps | 📶 ${p.ping}ms | score:${p.score} | ${p.isp} | ${p.proxy}`),
    );

    console.log(`\n💾 Lista salva em '${outputFile}' com ${saved.length} proxies.`);

    // ── OmniRoute export ──
    if (cfg.omniroute) {
      await exportOmniRoute(saved);
    }
  }

  // ── Persist ISP cache for next run ──
  await saveISPCache();
}

/** Fetch proxy lists from CDN sources, optionally merged with an OmniRoute import. */
async function loadProxies(omnirouteImport?: string): Promise<string[]> {
  const proxies: string[] = [];

  // CDN sources
  try {
    const cdn = await fetchProxySources();
    proxies.push(...cdn);
    console.log(`📋 Carregados ${cdn.length} proxies.`);
  } catch (e) {
    console.error(`❌ Erro ao carregar listas de proxies: ${(e as Error).message}`);
  }

  // OmniRoute import
  if (omnirouteImport) {
    try {
      const raw = await readFile(omnirouteImport, 'utf8');
      const imported = parseOmniRouteBulk(raw);
      proxies.push(...imported);
      console.log(`📥 Importados ${imported.length} proxies de '${omnirouteImport}'.`);
    } catch (e) {
      console.error(`❌ Erro ao importar '${omnirouteImport}': ${(e as Error).message}`);
    }
  }

  return proxies;
}

/** Export results in OmniRoute bulk format alongside the JSON output. */
async function exportOmniRoute(results: ProxyResult[]): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  const omniPath = 'bons_proxies_omniroute.txt';

  try {
    const text = formatAsOmniRouteBulk(results.map(r => ({ ...r, score: r.score ?? 0 })));
    await writeFile(omniPath, text, 'utf8');
    console.log(`📄 OmniRoute exportado em '${omniPath}'.`);
  } catch (e) {
    console.error(`❌ Erro ao exportar OmniRoute: ${(e as Error).message}`);
  }
}

main();
