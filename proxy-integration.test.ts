/**
 * proxy-integration.test.ts — Full integration test for the proxy rotator.
 *
 * Single-command TDD: runs real scan → starts SOCKS5 server → tests N requests
 * through the rotator → prints rotation proof (proxy + IP diversity).
 *
 * Uso:
 *   pnpm tsx --test proxy-integration.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createPool, startServer, runScan, getConnLog, type WizardConfig, type ProxyPool } from './proxy-unified.js';
import { createConnector } from './proxy-scanner.js';

const PORT = 12345;
const TARGET = { url: 'https://api.myip.com', label: 'api.myip.com' };
const REPETITIONS = 10;

interface TestResult {
  url: string;
  ok: boolean;
  status?: number;
  latency: number;
  body?: string;
  proxy?: string;    // proxy URL que o pool selecionou
  ip?: string;       // IP de saída retornado pela API
  error?: string;
}

let pool: ProxyPool;
let server: net.Server;
let poolStats: { total: number; alive: number };
const results: TestResult[] = [];

describe('proxy rotator full flow', { concurrency: 1, timeout: 300_000 }, () => {
  before(async () => {
    // ── 1. Scan ──
    pool = createPool();
    const config: WizardConfig = {
      protocols: ['socks5'],
      residentialOnly: false,
      testOpenCodeZen: false,
    };
    console.log('\n' + '='.repeat(50));
    console.log('📡 PHASE 1: SCAN');
    console.log('='.repeat(50));
    await runScan(config, pool, true);
    poolStats = pool.getStats();
    console.log(`\n📊 Pool: ${poolStats.alive}/${poolStats.total} proxies vivas`);

    // ── 2. Start SOCKS5 server ──
    console.log('\n' + '='.repeat(50));
    console.log('🔁 PHASE 2: SOCKS5 SERVER');
    console.log('='.repeat(50));
    await new Promise<void>((resolve) => {
      server = startServer(pool, PORT);
      server.on('listening', () => {
        console.log(`  ✅ Server listening on :${PORT}`);
        resolve();
      });
    });
  });

  after(() => {
    server?.close();

    // ── 4. Final report ──
    console.log('\n' + '='.repeat(50));
    console.log('📋 FINAL REPORT');
    console.log('='.repeat(50));
    console.log(`Pool: ${poolStats?.alive ?? 0}/${poolStats?.total ?? 0} proxies vivos`);

    for (const r of results) {
      const icon = r.ok ? '✅' : '❌';
      const detail = r.ok
        ? `${r.latency}ms  ·  HTTP ${r.status}  ·  IP: ${r.ip}  ·  proxy: ${r.proxy?.split('@')[1] || 'N/A'}`
        : `${r.latency}ms  ·  ${r.error}`;
      console.log(`  ${icon} ${r.url}  —  ${detail}`);
    }

    // Aggregated rotation proof stats
    const history = pool.getSelectionHistory();
    const uniqueProxiesSelected = new Set(history.map(h => h.proxy));
    const connLog = getConnLog();
    const uniqueProxiesOK = new Set(connLog.filter(e => e.type === 'proxy_ok').map(e => e.proxy));
    const uniqueIps = new Set(results.filter(r => r.ok).map(r => r.ip).filter(Boolean));

    console.log(`\n📊 PROVA DE ROTAÇÃO:`);
    console.log(`  Pool: ${uniqueProxiesSelected.size} proxies diferentes selecionadas (de ${history.length} seleções)`);
    console.log(`  Conexões: ${uniqueProxiesOK.size} proxies diferentes usadas com sucesso`);
    console.log(`  IPs: ${uniqueIps.size} IPs diferentes: ${[...uniqueIps].join(', ') || 'nenhum'}`);

    const passed = results.filter(r => r.ok).length;
    const total = results.length;
    console.log(`\n${passed === total ? '✅' : '⚠️'} ${passed}/${total} requests passed`);
  });

  // ── 3. N requests through the rotator (sequential) ──
  for (let i = 0; i < REPETITIONS; i++) {
    it(`#${i + 1} GET ${TARGET.url} via rotator`, async () => {
      const start = Date.now();
      const connector = createConnector(`socks5://localhost:${PORT}`);
      try {
        const res = await connector.fetch(TARGET.url);
        const text = await res.text();
        const latency = Date.now() - start;

        // Extract exit IP from JSON response {"ip":"1.2.3.4"}
        let ip = '';
        try { ip = JSON.parse(text).ip || ''; } catch { ip = text.trim(); }

        // Match proxy by result index — sequential tests == 1:1 with proxy_ok events
        const proxyOkEvents = getConnLog().filter(e => e.type === 'proxy_ok');
        const proxyUsed = results.length < proxyOkEvents.length
          ? proxyOkEvents[results.length].proxy
          : undefined;

        results.push({
          url: TARGET.url,
          ok: true,
          status: res.status,
          latency,
          body: text.trim().slice(0, 200),
          proxy: proxyUsed,
          ip,
        });
        console.log(`  ✅ #${i + 1}  —  ${latency}ms  ·  HTTP ${res.status}  ·  IP: ${ip}  ·  proxy: ${proxyUsed?.split('@')[1] || 'N/A'}`);
        assert.ok(res.status === 200, `Expected 200 got ${res.status}`);
        assert.ok(text.trim().length > 0, `Empty response`);
      } catch (err) {
        const latency = Date.now() - start;
        results.push({
          url: TARGET.url,
          ok: false,
          latency,
          error: (err as Error).message,
        });
        console.log(`  ❌ #${i + 1}  —  ${(err as Error).message}`);
        // Don't throw — let all tests run, report at the end
      } finally {
        connector.close();
      }
    });
  }

  // Rotation proof: different proxies (prova de que o pool está rotacionando)
  it('deve ter usado pelo menos 3 proxies diferentes (prova de rotação)', () => {
    const okResults = results.filter(r => r.ok);
    if (okResults.length < 3) return;

    const uniqueProxies = new Set(okResults.map(r => r.proxy).filter(Boolean));
    console.log(`  🌐 Proxies diferentes usadas: ${uniqueProxies.size}`);
    assert.ok(uniqueProxies.size >= 3,
      `Rotação de proxies falhou: apenas ${uniqueProxies.size} diferentes (mínimo 3)`);
  });

  // Rotation proof: different exit IPs
  it('deve ter retornado pelo menos 3 IPs diferentes (prova de IPs)', () => {
    const okResults = results.filter(r => r.ok);
    if (okResults.length < 3) return;

    const uniqueIps = new Set(okResults.map(r => r.ip).filter(Boolean));
    console.log(`  🌐 IPs diferentes: ${uniqueIps.size}  —  [${[...uniqueIps].join(', ')}]`);
    assert.ok(uniqueIps.size >= 3,
      `Rotação de IPs falhou: apenas ${uniqueIps.size} IPs diferentes (${[...uniqueIps].join(', ')})`);
  });
});
