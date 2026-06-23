import { readFile } from 'node:fs/promises';
import { OPENCODE_ZEN, SCANNER_DEFAULTS, PROTOCOLS } from './proxy-config.js';
import { parseCliArgs } from './proxy-cli.js';
import { runWizard } from './proxy-wizard.js';
import { createConnector, fetchProxySources, loadISPCache, saveISPCache, sortProxiesByHistory, testProxy } from './proxy-scanner.js';
import { persistProxyResults, readProxyResults } from './proxy-storage.js';
import { scoreProxyResult, compareProxyResults, type ProxyResult, type ScoredProxyResult } from './proxy-results.js';
import { parseOmniRouteBulk, formatAsOmniRouteBulk } from './proxy-omniroute.js';

// ── Config ──
const TEST_SAMPLE_SIZE = 30;
const DEFAULT_CONCURRENCY = 200;

const args = process.argv.slice(2);

// ── Efficient concurrent map (worker-pool pattern) ──────────────────────────────
//
// Replaces `p-limit` with zero-dependency worker-pool. Each "worker" pulls the
// next item until all are done — avoids the closure overhead of per-item queuing.
//
// For I/O-bound work (network requests) this is the most efficient pattern in
// Node.js — the event loop handles I/O scheduling at the OS level; the pool
// just keeps N concurrent slots filled.

async function workerPool<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
      } catch {
        // Individual task failures are handled inside `fn` → this is a safety net.
      }
    }
  }

  const size = Math.min(concurrency, items.length || 1);
  await Promise.allSettled(Array.from({ length: size }, () => worker()));
  return results;
}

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

  console.log(cfg.isTestMode ? '🧪 MODO DE TESTE' : '🌍 MODO SCAN GLOBAL');

  const protocolInfo = cfg.protocols.join(', ');
  const scoreInfo = cfg.minScore > 0 ? `, score >= ${cfg.minScore}` : '';
  const resInfo = cfg.residentialOnly ? ', apenas residenciais' : '';
  const omniInfo = cfg.omniroute ? ', com OmniRoute' : '';
  const zenInfo = cfg.testOpenCodeZen ? ', + OpenCode Zen' : '';
  const debugInfo = cfg.isDebug ? ', debug' : '';
  console.log(`📋 Filtros: ${protocolInfo}${scoreInfo}${resInfo}${omniInfo}${zenInfo}${debugInfo}`);

  if (cfg.isDebug) console.log('🔍 Debug:', JSON.stringify(cfg, null, 2));

  // ── Load ISP cache from disk ──
  await loadISPCache();

  let proxiesToTest: string[] = await loadProxies(cfg.omnirouteImport);

  if (!proxiesToTest.length) return;

  if (cfg.isTestMode && proxiesToTest.length > TEST_SAMPLE_SIZE) {
    if (cfg.isDebug) console.log(`🔍 Debug: amostrando ${TEST_SAMPLE_SIZE} de ${proxiesToTest.length} proxies`);
    proxiesToTest = proxiesToTest.slice(0, TEST_SAMPLE_SIZE);
  }

  const acceptedProtocols = new Set(cfg.protocols);

  // ── Protocol breakdown ──
  const protoCount = new Map<string, number>();
  for (const p of proxiesToTest) {
    const scheme = (p.split('://')[0] || 'http').toLowerCase();
    protoCount.set(scheme, (protoCount.get(scheme) || 0) + 1);
  }
  const breakdown = [...protoCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([p, c]) => `${p}:${c}`).join(', ');
  console.log(`📊 Breakdown: ${breakdown}`);

  // ── Pre-filter by protocol (only test what user asked for) ──
  let orderedProxies = proxiesToTest;
  if (cfg.protocols.length < PROTOCOLS.length) {
    orderedProxies = proxiesToTest.filter(p => {
      const s = (p.split('://')[0] || 'http').toLowerCase();
      return acceptedProtocols.has(s as any);
    });
    console.log(`🔍 ${orderedProxies.length}/${proxiesToTest.length} serão testados (filtro: ${cfg.protocols.join(',')})`);
  }

  if (cfg.isDebug) console.log(`🔍 Debug: ${orderedProxies.length} proxies para testar`);

  // ── Prioritise: test historically good ISPs first ──
  try {
    const history = await readProxyResults(outputFile);
    orderedProxies = sortProxiesByHistory(orderedProxies, history);
  } catch {
    // No history yet → keep original order.
  }

  const concurrency = cfg.isTestMode ? 5 : DEFAULT_CONCURRENCY;
  const acceptedSet = acceptedProtocols;

  // ── Test harness ──
  const testOne = (proxy: string): Promise<ProxyResult | null> =>
    testProxy({
      proxyStr: proxy,
      isTestMode: cfg.isTestMode,
      includeCloud: !cfg.residentialOnly,
      acceptedProtocols: acceptedSet,
      probeTimeoutMs: SCANNER_DEFAULTS.pingTimeoutMs,
    });

  // Log result if it is useful enough (fast or cloud — speed no longer displayed).
  const logResult = (scored: ScoredProxyResult): void => {
    const icon = scored.isCloud ? '💎' : '🟢';
    console.log(`[${scored.ping}ms|score:${scored.score}] ${icon} ${scored.proxy} | ${scored.isp}`);
  };

  let results: ScoredProxyResult[];

  // ── Scan: worker pool with progress ──
  let testedCount = 0;
  const progressTimer = setInterval(() => {
    if (testedCount > 0 && !cfg.isTestMode) {
      console.log(`⏳ ${testedCount}/${orderedProxies.length} verificados... (${cfg.protocols.join(',')}, score≥${cfg.minScore})`);
    }
  }, cfg.isTestMode ? 1_000 : 4_000);

  const testOneWithProgress = (proxy: string): Promise<ProxyResult | null> =>
    testOne(proxy).then(r => { testedCount++; return r; });

  const rawResults = await workerPool(orderedProxies, testOneWithProgress, concurrency);
  clearInterval(progressTimer);

  results = rawResults
    .filter((r): r is NonNullable<typeof r> => r != null)
    .map(r => {
      const scored = scoreProxyResult(r);
      logResult(scored);
      return scored;
    })
    .filter(r => r.score >= cfg.minScore);

  results.sort(compareProxyResults);

  if (cfg.isDebug) {
    const nullCount = rawResults.filter(r => r == null).length;
    console.log(`🔍 Debug: ${nullCount} nulas, ${rawResults.length - nullCount} válidas, ${results.length} aprovadas`);
  }

  const probedCount = rawResults.filter(r => r != null).length;
  console.log(`\n✅ ${orderedProxies.length} testados · ${probedCount} responderam · ${results.length} aprovados (score ≥ ${cfg.minScore})`);

  if (results.length < 3 && cfg.isTestMode) {
    console.log(`\n⚠️  ${results.length < 1 ? 'Nenhuma' : `Apenas ${results.length}`} proxy aprovada${results.length !== 1 ? 's' : ''}. Algo pode estar errado com o teste.`);
  }

  if (results.length === 0 && probedCount > 0) {
    console.log('\n⚠️  Nenhuma proxy aprovada. Sugestões:');
    console.log('   · Reduza --min-score (atual: ' + cfg.minScore + ')');
    if (cfg.residentialOnly) console.log('   · Remova --residential-only para incluir datacenters');
    console.log('   · Execute de novo — listas públicas de proxy mudam rapidamente');
  }

  if (results.length > 0) {
      const saved = await persistProxyResults(outputFile, results);

      // Ranking completo do scan atual
      if (saved.length > 0) {
        console.log(`\n🏆 RANKING — ${cfg.protocols.join(',')} (score≥${cfg.minScore}):`);
        saved.forEach(p =>
          console.log(`📶 ${p.ping}ms | score:${p.score} | ${p.isp} | ${p.proxy}`),
        );
      }

      console.log(`\n💾 ${results.length} proxies salvas em '${outputFile}'.`);

      // ── OpenCode Zen test (antes do OmniRoute, para filtrar export) ──
      let proxiesToExport = saved;

      if (cfg.testOpenCodeZen) {
        proxiesToExport = await testProxiesWithOpenCodeZen(saved);
      }

      // ── OmniRoute export (só OpenCode-verified se testado) ──
      if (cfg.omniroute) {
        await exportOmniRoute(proxiesToExport);
        if (cfg.testOpenCodeZen) {
          console.log(`🔒 OmniRoute contém apenas ${proxiesToExport.length} proxies verificadas com OpenCode Zen`);
        }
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
async function exportOmniRoute(results: ScoredProxyResult[]): Promise<void> {
  const { writeFile } = await import('node:fs/promises');
  const omniPath = 'bons_proxies_omniroute.txt';

  try {
    const text = formatAsOmniRouteBulk(results);
    await writeFile(omniPath, text, 'utf8');
    console.log(`📄 OmniRoute exportado em '${omniPath}'.`);
  } catch (e) {
    console.error(`❌ Erro ao exportar OmniRoute: ${(e as Error).message}`);
  }
}

// ── OpenCode Zen Test ──────────────────────────────────────────────────────────

interface OpenCodeZenResult {
  proxy: string;
  ok: boolean;
  pingMs: number;
  error?: string;
}

/** Concurrency for OpenCode Zen API testing. */
const OPENCODE_ZEN_CONCURRENCY = 50;

/**
 * Test each approved proxy by making a single real chat-completion call
 * through it to the OpenCode Zen API. A proxy is considered working if
 * the API responds with HTTP 200 — proving the proxy can carry real
 * model traffic.
 *
 * Reports success per proxy and a summary line.
 * Uses the same worker-pool pattern as the main scanner for parallel throughput.
 */
async function testProxiesWithOpenCodeZen(proxies: ScoredProxyResult[]): Promise<ScoredProxyResult[]> {
  console.log(`\n🔍 Testando proxies com OpenCode Zen (1 chamada real, concorrência: ${OPENCODE_ZEN_CONCURRENCY})...`);

  const testPayload = JSON.stringify({
    model: OPENCODE_ZEN.model,
    messages: [{ role: 'user', content: 'Responda em português: quais são as principais vantagens de usar proxies residenciais?' }],
  });

  const testOne = async (scored: ScoredProxyResult): Promise<OpenCodeZenResult> => {
    const MAX_RETRIES = 2;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const connector = createConnector(scored.proxy, true, 120_000);
      if (!connector) {
        return { proxy: scored.proxy, ok: false, pingMs: 0, error: 'connector' };
      }

      let pingMs = 0;
      let error = '';
      let isRateLimited = false;

      try {
        const startedAt = performance.now();
        const response = await connector.fetch(
          `${OPENCODE_ZEN.baseUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${OPENCODE_ZEN.apiKey}`,
            },
            body: testPayload,
            signal: AbortSignal.timeout(120_000),
          },
        );
        pingMs = Math.round(performance.now() - startedAt);

        if (response.ok) {
          const raw = await response.text();
          const resumo = raw.trim().slice(0, 120).replace(/\s+/g, ' ');
          console.log(`  ✅ ${scored.proxy} — ${pingMs}ms | ${resumo}...`);
          connector.close();
          return { proxy: scored.proxy, ok: true, pingMs };
        }

        if (response.status === 429) {
          isRateLimited = true;
          error = 'HTTP 429 (rate limited)';
        } else {
          error = `HTTP ${response.status}`;
        }
      } catch (err) {
        error = (err as Error).message;
      }

      connector.close();

      if (isRateLimited || attempt === MAX_RETRIES) {
        return { proxy: scored.proxy, ok: false, pingMs, error };
      }
    }

    return { proxy: scored.proxy, ok: false, pingMs: 0, error: 'unexpected' };
  };

  const results = await workerPool(proxies, testOne, OPENCODE_ZEN_CONCURRENCY);

  const passed = results.filter(r => r.ok);
  console.log(`\n📊 OpenCode Zen: ${passed.length}/${results.length} proxies responderam`);

  if (passed.length > 0) {
    const sorted = passed.sort((a, b) => a.pingMs - b.pingMs);
    console.log(`⚡ RANKING OpenCode Zen:`);
    sorted.forEach((p, i) => console.log(`  ${i + 1}. ${p.pingMs}ms (${p.proxy})`));
  }

  return proxies.filter((_, i) => results[i]?.ok);
}

main();
