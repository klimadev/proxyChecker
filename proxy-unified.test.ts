import assert from 'node:assert/strict';
import test from 'node:test';
import { createPool, runScan, validateWizardConfig, type WizardConfig } from './proxy-unified.js';
import { fetchProxySources } from './proxy-scanner.js';

// ═════════════════════════════════════════════════════════════════════════════
// 🏊 ProxyPool — In-memory pool with round-robin rotation
// ═════════════════════════════════════════════════════════════════════════════

test('createPool returns empty pool', () => {
  const pool = createPool();
  assert.equal(pool.getAliveCount(), 0);
  assert.deepEqual(pool.getAll(), []);
});

test('add inserts new proxy entry', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://1.2.3.4:1080', ping: 100, isp: 'A', country: 'US', isResidential: true });
  assert.equal(pool.getAliveCount(), 1);
  assert.equal(pool.getAll()[0].proxy, 'socks5://1.2.3.4:1080');
});

test('add replaces existing proxy URL, keeping better ping', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://1.2.3.4:1080', ping: 200, isp: 'A', country: 'US', isResidential: true });
  pool.add({ proxy: 'socks5://1.2.3.4:1080', ping: 50, isp: 'B', country: 'US', isResidential: true });
  assert.equal(pool.getAliveCount(), 1);
  assert.equal(pool.getAll()[0].ping, 50);
});

test('add marks new entry as alive', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://1.2.3.4:1080', ping: 100, isp: '', country: '', isResidential: false });
  assert.equal(pool.getAll()[0].alive, true);
  assert.equal(pool.getAll()[0].consecutiveFailures, 0);
});

test('next returns null on empty pool', () => {
  const pool = createPool();
  assert.equal(pool.next(), null);
});

test('next returns only alive proxies in order', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://c:1080', ping: 200, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://a:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 50, isp: '', country: '', isResidential: false });
  assert.equal(pool.next(), 'socks5://b:1080');
  assert.equal(pool.next(), 'socks5://a:1080');
  assert.equal(pool.next(), 'socks5://c:1080');
});

test('next round-robins after full cycle', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  assert.equal(pool.next(), 'socks5://a:1080');
  assert.equal(pool.next(), 'socks5://b:1080');
  assert.equal(pool.next(), 'socks5://a:1080');
});

test('next skips dead proxies', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.getAll()[0].alive = false; // mark 'a' dead
  assert.equal(pool.next(), 'socks5://b:1080');
  assert.equal(pool.next(), 'socks5://b:1080');
});

test('next avoids recently used proxies', () => {
  const pool = createPool({ cooldownMs: 10_000 });
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://c:1080', ping: 150, isp: '', country: '', isResidential: false });
  const first = pool.next();
  assert(first);
  const second = pool.next();
  assert(second);
  assert.notEqual(second, first);
  const third = pool.next();
  assert.equal(third, 'socks5://c:1080');
});

test('next falls back to least-recently-used when all are on cooldown', () => {
  const pool = createPool({ cooldownMs: 1_000_000 });
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.next();
  pool.next();
  const fallback = pool.next();
  assert(fallback);
});

test('remove takes proxy out of pool', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.remove('socks5://a:1080');
  assert.equal(pool.getAliveCount(), 1);
  assert.equal(pool.getAll()[0].proxy, 'socks5://b:1080');
});

test('markDead removes after 5 consecutive failures', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.markDead('socks5://a:1080'); // 1
  assert.equal(pool.getAliveCount(), 1); // still alive at 1
  pool.markDead('socks5://a:1080'); // 2
  pool.markDead('socks5://a:1080'); // 3
  assert.equal(pool.getAliveCount(), 1); // still alive at 3
  pool.markDead('socks5://a:1080'); // 4
  assert.equal(pool.getAliveCount(), 1); // still alive at 4
  pool.markDead('socks5://a:1080'); // 5 → alive = false
  assert.equal(pool.getAliveCount(), 0);
  assert.equal(pool.getAll().length, 1);
});

test('getStats returns correct counts', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  pool.add({ proxy: 'socks5://b:1080', ping: 100, isp: '', country: '', isResidential: false });
  pool.getAll()[0].alive = false;
  const stats = pool.getStats();
  assert.equal(stats.total, 2);
  assert.equal(stats.alive, 1);
});

test('resetFailures sets consecutiveFailures to 0 and marks alive', () => {
  const pool = createPool();
  pool.add({ proxy: 'socks5://a:1080', ping: 50, isp: '', country: '', isResidential: false });
  const entry = pool.getAll()[0];
  entry.consecutiveFailures = 5;
  entry.alive = false;
  pool.resetFailures('socks5://a:1080');
  assert.equal(entry.consecutiveFailures, 0);
  assert.equal(entry.alive, true);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🧙 Wizard — Config validation
// ═════════════════════════════════════════════════════════════════════════════

test('validateWizardConfig accepts valid config', () => {
  const cfg: WizardConfig = { protocols: ['http', 'socks5'] as any, residentialOnly: false, testOpenCodeZen: false };
  assert.equal(validateWizardConfig(cfg).valid, true);
});

test('validateWizardConfig rejects empty protocols', () => {
  const cfg: WizardConfig = { protocols: [], residentialOnly: false, testOpenCodeZen: false };
  assert.equal(validateWizardConfig(cfg).valid, false);
});

test('validateWizardConfig rejects unknown protocol', () => {
  const cfg: WizardConfig = { protocols: ['ftp'] as any, residentialOnly: false, testOpenCodeZen: false };
  assert.equal(validateWizardConfig(cfg).valid, false);
});

// ═════════════════════════════════════════════════════════════════════════════
// 🚀 Performance — Teste real com listas CDN e scan completo
// ═════════════════════════════════════════════════════════════════════════════

test('scan performance: busca listas reais, filtra socks5, completa em <360s', { timeout: 360_000 }, async () => {
  console.log('\n=== Teste de Performance: Scan Real ===');

  // 1. Buscar listas reais
  console.time('fetch');
  const raw = await fetchProxySources();
  console.timeEnd('fetch');

  // 2. Filtrar só socks5
  const socks5 = raw.filter(t => t.entry.toLowerCase().startsWith('socks5'));
  console.log(`📋 ${raw.length} carregados, ${socks5.length} socks5 candidatos`);

  if (socks5.length < 100) {
    console.log('⚠️  Menos de 100 proxies socks5 encontradas, teste pode não refletir performance real');
  }

  // 3. Criar pool e config
  const pool = createPool();
  const config: WizardConfig = {
    protocols: ['socks5'],
    residentialOnly: false,
    testOpenCodeZen: false,
    port: 1080,
  };

  // 4. Rodar scan completo (inclui TCP pre-filter + SOCKS test)
  console.time('scan');
  await runScan(config, pool, /* isInitial */ true);
  console.timeEnd('scan');

  // 5. Verificar resultados
  const stats = pool.getStats();
  console.log(`📊 Pool final: ${stats.alive}/${stats.total} vivas`);

  // A pool tem pelo menos alguma entrada (pode ser 0 se nenhuma proxy funcionar, mas o scan não deve crashar)
  assert.equal(typeof stats.total, 'number');
  assert.equal(typeof stats.alive, 'number');
  assert.ok(stats.total >= 0);
  assert.ok(stats.alive >= 0);
  assert.ok(stats.alive <= stats.total);

  console.log('=== Teste de Performance concluído ===\n');
});
