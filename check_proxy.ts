import { readFile } from 'node:fs/promises';
import { OPENCODE_ZEN, SCANNER_DEFAULTS, PROTOCOLS } from './proxy-config.js';
import { parseCliArgs } from './proxy-cli.js';
import { runWizard } from './proxy-wizard.js';
import { createConnector, fetchProxySources, loadISPCache, saveISPCache, sortProxiesByHistory, testProxy } from './proxy-scanner.js';
import { persistProxyResults, readProxyResults } from './proxy-storage.js';
import { scoreProxyResult, compareProxyResults, type ProxyResult, type ScoredProxyResult } from './proxy-results.js';
import { parseOmniRouteBulk, formatAsOmniRouteBulk } from './proxy-omniroute.js';

// ── Config ──
const TEST_TARGET_PROXY = 'socks5://104.248.197.67:1080';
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

  console.log(cfg.isTestMode ? '🧪 MODO DE TESTE ÚNICO' : '🌍 MODO SCAN GLOBAL');

  if (!cfg.isTestMode) {
    const protocolInfo = cfg.protocols.join(', ');
    const scoreInfo = cfg.minScore > 0 ? `, score >= ${cfg.minScore}` : '';
    const resInfo = cfg.residentialOnly ? ', apenas residenciais' : '';
    const omniInfo = cfg.omniroute ? ', com OmniRoute' : '';
    const zenInfo = cfg.testOpenCodeZen ? ', + OpenCode Zen' : '';
    console.log(`📋 Filtros: ${protocolInfo}${scoreInfo}${resInfo}${omniInfo}${zenInfo}`);
  }

  // ── Load ISP cache from disk ──
  await loadISPCache();

  const proxiesToTest: string[] = cfg.isTestMode
    ? [TEST_TARGET_PROXY]
    : await loadProxies(cfg.omnirouteImport);

  if (!proxiesToTest.length && !cfg.isTestMode) return;

  const acceptedProtocols = new Set(cfg.protocols);

  // ── Protocol breakdown (global mode) ──
  if (!cfg.isTestMode) {
    const protoCount = new Map<string, number>();
    for (const p of proxiesToTest) {
      const scheme = (p.split('://')[0] || 'http').toLowerCase();
      protoCount.set(scheme, (protoCount.get(scheme) || 0) + 1);
    }
    const breakdown = [...protoCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([p, c]) => `${p}:${c}`).join(', ');
    console.log(`📊 Breakdown: ${breakdown}`);
  }

  // ── Pre-filter by protocol (only test what user asked for) ──
  let orderedProxies = proxiesToTest;
  if (!cfg.isTestMode && cfg.protocols.length < PROTOCOLS.length) {
    orderedProxies = proxiesToTest.filter(p => {
      const s = (p.split('://')[0] || 'http').toLowerCase();
      return acceptedProtocols.has(s as any);
    });
    console.log(`🔍 ${orderedProxies.length}/${proxiesToTest.length} serão testados (filtro: ${cfg.protocols.join(',')})`);
  }

  // ── Prioritise: test historically good ISPs first ──
  if (!cfg.isTestMode) {
    try {
      const history = await readProxyResults(outputFile);
      orderedProxies = sortProxiesByHistory(orderedProxies, history);
    } catch {
      // No history yet → keep original order.
    }
  }

  const concurrency = cfg.isTestMode ? 1 : DEFAULT_CONCURRENCY;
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

  if (cfg.isTestMode) {
    // ── Single-proxy test mode (verbose) ──
    const result = await testOne(orderedProxies[0]);
    if (result) {
      const scored = scoreProxyResult(result);
      if (scored.score >= cfg.minScore) {
        results = [scored];
        console.log('\n🎉 RELATÓRIO FINAL:');
        console.log(`   Ping:    ${scored.ping}ms`);
        console.log(`   Score:   ${scored.score}`);
        console.log(`   Type:    ${scored.isCloud ? 'DATACENTER (Cloud)' : 'RESIDENCIAL'}`);
        console.log(`   ISP:     ${scored.isp} (${scored.country})`);
        console.log(`   Proxy:   ${scored.proxy}\n`);
      } else {
        console.log('\n⚠️  Proxy abaixo do score mínimo.\n');
        results = [];
      }
    } else {
      console.log('\n⚠️  Modo de teste concluído sem proxy válido.\n');
      results = [];
    }
  } else {
    // ── Bulk mode: high concurrency, muted logging ──
    // We report only the "good" ones inline (cloud or high-scoring).
    let testedCount = 0;
    const progressTimer = setInterval(() => {
      if (testedCount > 0) {
        console.log(`⏳ ${testedCount}/${orderedProxies.length} verificados... (${cfg.protocols.join(',')}, score≥${cfg.minScore})`);
      }
    }, 4_000);

    const testOneWithProgress = (proxy: string): Promise<ProxyResult | null> =>
      testOne(proxy).then(r => { testedCount++; return r; });

    const rawResults = await workerPool(orderedProxies, testOneWithProgress, concurrency);
    clearInterval(progressTimer);

    results = rawResults
      .filter((r): r is NonNullable<typeof r> => r != null)
      .map(r => {
        const scored = scoreProxyResult(r);
        if (scored.score >= cfg.minScore) {
          // Log only interesting results
          if (scored.isCloud || scored.score > 50) logResult(scored);
        }
        return scored;
      })
      .filter(r => r.score >= cfg.minScore);

    results.sort(compareProxyResults);

    const probedCount = rawResults.filter(r => r != null).length;
    console.log(`\n✅ ${proxiesToTest.length} carregados · ${rawResults.length} filtrados · ${probedCount} responderam · ${results.length} aprovados (score >= ${cfg.minScore})`);

    if (results.length === 0 && probedCount > 0) {
      console.log('\n⚠️  Nenhuma proxy aprovada. Sugestões:');
      console.log('   · Tente --test para verificar conectividade com proxy específico');
      console.log('   · Reduza --min-score (atual: ' + cfg.minScore + ')');
      if (cfg.residentialOnly) console.log('   · Remova --residential-only para incluir datacenters');
      console.log('   · Execute de novo — listas públicas de proxy mudam rapidamente');
    }
  }

  if (!cfg.isTestMode) {
    if (results.length > 0) {
      const saved = await persistProxyResults(outputFile, results);

      // TOP 5 apenas do scan atual
      const topFromRun = saved.slice(0, 5);
      if (topFromRun.length > 0) {
        console.log(`\n🏆 TOP 5 — ${cfg.protocols.join(',')} (score≥${cfg.minScore}):`);
        topFromRun.forEach(p =>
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

/** Concurrency for OpenCode Zen API testing (conservative — external API rate limits). */
const OPENCODE_ZEN_CONCURRENCY = 20;

/**
 * Test each approved proxy by making a single chat-completion call through it
 * to the OpenCode Zen API (OpenAI-compatible endpoint).
 *
 * Reports success/failure per proxy and a summary line.
 * Uses the same worker-pool pattern as the main scanner for parallel throughput.
 */
async function testProxiesWithOpenCodeZen(proxies: ScoredProxyResult[]): Promise<ScoredProxyResult[]> {
  console.log('\n🔍 Testando proxies com OpenCode Zen (concorrência: ${OPENCODE_ZEN_CONCURRENCY})...');

  const testOne = async (scored: ScoredProxyResult): Promise<OpenCodeZenResult> => {
    const connector = createConnector(scored.proxy, true); // valida TLS certificado
    if (!connector) {
      return { proxy: scored.proxy, ok: false, pingMs: 0, error: 'connector' };
    }

    const testPayload = JSON.stringify({
      model: OPENCODE_ZEN.model,
      messages: [{ role: 'user', content: '.' }],
      max_tokens: 1,
    });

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
          signal: AbortSignal.timeout(15_000),
        },
      );
      const elapsed = Math.round(performance.now() - startedAt);
      const ok = response.ok;

      if (ok) {
        console.log(`  ✅ ${scored.proxy} — OpenCode Zen OK (${elapsed}ms)`);
      } else {
        console.log(`  ❌ ${scored.proxy} — HTTP ${response.status} (${elapsed}ms)`);
      }

      return { proxy: scored.proxy, ok, pingMs: elapsed };
    } catch (err) {
      console.log(`  ❌ ${scored.proxy} — falha: ${(err as Error).message}`);
      return { proxy: scored.proxy, ok: false, pingMs: 0, error: (err as Error).message };
    } finally {
      connector.close();
    }
  };

  const results = await workerPool(proxies, testOne, OPENCODE_ZEN_CONCURRENCY);

  const passed = results.filter(r => r.ok);
  console.log(`\n📊 OpenCode Zen: ${passed.length}/${results.length} proxies funcionaram`);

  if (passed.length > 0) {
    const best = passed.sort((a, b) => a.pingMs - b.pingMs)[0];
    console.log(`⚡ Mais rápido: ${best.pingMs}ms (${best.proxy})`);
  }

  // Return only proxies that passed the OpenCode Zen test
  return proxies.filter((_, i) => results[i]?.ok);
}

main();
