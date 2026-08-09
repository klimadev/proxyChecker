/**
 * proxy-unified.ts — Proxy Checker + Rotator unificado.
 *
 * Wizard interativo → scan completo → [opencode] → server SOCKS5 :1080.
 * Health check periódico (conectividade, sem modelo) + full scan em background.
 *
 * Uso:
 *   pnpm build && node ./dist/proxy-unified.js
 */

import * as p from '@clack/prompts';
import net from 'node:net';
import https from 'node:https';
import pLimit from 'p-limit';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { SocksClient } from 'socks';
import { PROTOCOLS, PROTOCOL_LABELS, PROXY_SOURCE_URLS, OPENCODE_ZEN, SCANNER_DEFAULTS, type Protocol } from './proxy-config.js';
import { fetchProxySources, testProxy, createConnector } from './proxy-scanner.js';
import { normalizeProxyPerformance } from './proxy-scoring.js';
import { dashboard } from './proxy-logger.js';
// ═════════════════════════════════════════════════════════════════════════════
// Types
// ═════════════════════════════════════════════════════════════════════════════

export interface WizardConfig {
  protocols: Protocol[];
  residentialOnly: boolean;
  testOpenCodeZen: boolean;
  port: number;
}

export interface PoolEntry {
  proxy: string;
  ping: number;
  score: number;
  isp: string;
  country: string;
  isResidential: boolean;
  alive: boolean;
  consecutiveFailures: number;
  lastUsedAt: number;
  /** Short tag of the CDN/list the proxy came from (e.g. 'proxifly', 'proxyscrape-v4'). */
  source: string;
}

/** Input for pool.add() — score is optional, calculated from ping if omitted. */
export type PoolEntryInput = Omit<PoolEntry, 'alive' | 'consecutiveFailures' | 'lastUsedAt'> & { score?: number };

interface PoolOptions {
  cooldownMs?: number;
}

export interface PoolStats {
  total: number;
  alive: number;
}

export interface ProxyPool {
  add: (entry: PoolEntryInput) => void;
  remove: (proxyUrl: string) => void;
  next: () => string | null;
  getAll: () => PoolEntry[];
  /** Lookup a pool entry by URL. Returns null if not in the pool. */
  getEntry: (proxyUrl: string) => PoolEntry | null;
  getAliveCount: () => number;
  getStats: () => PoolStats;
  markDead: (proxyUrl: string) => void;
  resetFailures: (proxyUrl: string) => void;
  getSelectionHistory: () => Array<{ proxy: string; ts: number }>;
}

// ── Connection Logging ──

export interface ConnectionEvent {
  connId: number;
  ts: number;
  type: 'connect' | 'target' | 'proxy_try' | 'proxy_ok' | 'proxy_fail' | 'direct' | 'direct_ok' | 'direct_fail' | 'close';
  target?: string;
  proxy?: string;
  ms?: number;
  error?: string;
  upBytes?: number;
  downBytes?: number;
}

let connSeq = 0;
const connLog: ConnectionEvent[] = [];
const MAX_CONN_LOG = 1000;

function addConnEvent(ev: ConnectionEvent): void {
  if (connLog.length >= MAX_CONN_LOG) connLog.shift();
  connLog.push(ev);
}

export function getConnLog(): ConnectionEvent[] {
  return connLog;
}

export function clearConnLog(): void {
  connSeq = 0;
  connLog.length = 0;
}

// ═════════════════════════════════════════════════════════════════════════════
// ProxyPool — In-memory pool with score-weighted + anti-repetição
// ═════════════════════════════════════════════════════════════════════════════

const POOL_COOLDOWN_MS = 15_000;

export function createPool(opts?: PoolOptions): ProxyPool {
  const cooldownMs = opts?.cooldownMs ?? POOL_COOLDOWN_MS;
  const entries: PoolEntry[] = [];
  const selectionHistory: Array<{ proxy: string; ts: number }> = [];

  /** Recalculate score factoring in stability (consecutive failures). */
  function recalcScore(entry: PoolEntry): void {
    const baseScore = normalizeProxyPerformance({ ping: entry.ping }).score;
    const stabilityPenalty = Math.min(entry.consecutiveFailures * 10, 50);
    entry.score = Math.max(0, baseScore - stabilityPenalty);
  }

  function add(raw: PoolEntryInput): void {
    const existing = entries.find(e => e.proxy === raw.proxy);
    if (existing) {
      // ponytail: revive dead proxies when scan re-discovers them
      if (!existing.alive) {
        existing.alive = true;
        existing.consecutiveFailures = 0;
      }
      if (raw.ping < existing.ping) existing.ping = raw.ping;
      existing.score = raw.score ?? normalizeProxyPerformance({ ping: raw.ping }).score;
      existing.isp = raw.isp;
      existing.country = raw.country;
      existing.isResidential = raw.isResidential;
      if (raw.source) existing.source = raw.source; // keep first-seen provider tag
      recalcScore(existing);
      entries.sort((a, b) => b.score - a.score);
      return;
    }
    const score = raw.score ?? normalizeProxyPerformance({ ping: raw.ping }).score;
    entries.push({ ...raw, score, alive: true, consecutiveFailures: 0, lastUsedAt: 0, source: raw.source ?? 'unknown' });
    entries.sort((a, b) => b.score - a.score);
  }

  function remove(proxyUrl: string): void {
    const idx = entries.findIndex(e => e.proxy === proxyUrl);
    if (idx !== -1) entries.splice(idx, 1);
  }

  function next(): string | null {
    const alive = entries.filter(e => e.alive);
    if (alive.length === 0) return null;

    const now = Date.now();
    const cooled = alive.filter(e => now - e.lastUsedAt > cooldownMs);
    if (cooled.length > 0) {
      // ponytail: pick oldest-used among cooled (natural rotation across all proxies)
      cooled.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      cooled[0].lastUsedAt = now;
      selectionHistory.push({ proxy: cooled[0].proxy, ts: now });
      return cooled[0].proxy;
    }

    // All on cooldown — pick least recently used
    alive.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    alive[0].lastUsedAt = now;
    selectionHistory.push({ proxy: alive[0].proxy, ts: now });
    return alive[0].proxy;
  }

  function getAll(): PoolEntry[] { return entries; }
  function getAliveCount(): number { return entries.filter(e => e.alive).length; }
  function getStats(): PoolStats {
    return { total: entries.length, alive: entries.filter(e => e.alive).length };
  }

  function markDead(proxyUrl: string): void {
    const entry = entries.find(e => e.proxy === proxyUrl);
    if (!entry) return;
    entry.consecutiveFailures += 1;
    recalcScore(entry);
    if (entry.consecutiveFailures >= 5) entry.alive = false;
  }

  function resetFailures(proxyUrl: string): void {
    const entry = entries.find(e => e.proxy === proxyUrl);
    if (!entry) return;
    entry.consecutiveFailures = 0;
    entry.alive = true;
    recalcScore(entry);
  }

  function getEntry(proxyUrl: string): PoolEntry | null {
    return entries.find(e => e.proxy === proxyUrl) ?? null;
  }

  return { add, remove, next, getAll, getEntry, getAliveCount, getStats, markDead, resetFailures, getSelectionHistory: () => selectionHistory };
}

// ═════════════════════════════════════════════════════════════════════════════
// Validation
// ═════════════════════════════════════════════════════════════════════════════

export function validateWizardConfig(cfg: WizardConfig): { valid: boolean; error?: string } {
  if (!cfg.protocols || cfg.protocols.length === 0) {
    return { valid: false, error: 'Pelo menos um protocolo é obrigatório' };
  }
  if (cfg.protocols.some(p => !(PROTOCOLS as readonly string[]).includes(p))) {
    return { valid: false, error: 'Protocolo inválido' };
  }
  return { valid: true };
}

// ═════════════════════════════════════════════════════════════════════════════
// Wizard — @clack/prompts interativo
// ═════════════════════════════════════════════════════════════════════════════

export async function runWizard(): Promise<WizardConfig> {
  console.clear();
  p.intro('Proxy Unificado — Checker + Rotator');

  const protocolValues = (await p.multiselect({
    message: 'Protocolos aceitos (Espaço=alternar, Enter=confirmar):',
    options: PROTOCOLS.map(p => ({
      value: p,
      label: `${PROTOCOL_LABELS[p]} (${p}://)`,
    })),
    required: true,
    initialValues: [...PROTOCOLS],
  })) as Protocol[];

  const residentialOnly = await p.confirm({
    message: 'Apenas proxies residenciais?',
    initialValue: false,
  });

  const testOpenCodeZen = await p.confirm({
    message: 'Testar com OpenCode Zen? (chamada real de modelo, uma vez)',
    initialValue: false,
  });

  const portInput = await p.text({
    message: 'Porta do servidor SOCKS5:',
    placeholder: '1080',
    initialValue: '1080',
    validate: (v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 65535) return 'Porta inválida (1-65535)';
    },
  }) as string;

  p.note(
    `Protocolos:       ${protocolValues.join(', ')}\n` +
    `Residenciais?     ${residentialOnly ? 'Sim' : 'Não'}\n` +
    `OpenCode Zen?     ${testOpenCodeZen ? 'Sim (contínuo)' : 'Não'}\n` +
    `Porta SOCKS5:     ${portInput}`,
    'Resumo',
  );

  return { protocols: protocolValues, residentialOnly, testOpenCodeZen, port: Number(portInput) };
}

// ═════════════════════════════════════════════════════════════════════════════
// Scan — Worker pool com probe completo
// ═════════════════════════════════════════════════════════════════════════════

export async function runScan(config: WizardConfig, pool: ProxyPool, isInitial = false): Promise<void> {
  const isDebug = isInitial;

  console.log(`\n📡 Baixando listas de proxies...`);
  let tagged: Awaited<ReturnType<typeof fetchProxySources>>;
  try {
    tagged = await fetchProxySources();
  } catch (e) {
    if (isInitial) {
      console.error(`❌ Erro ao carregar listas: ${(e as Error).message}`);
      return;
    }
    return;
  }

  const acceptedProtocols = new Set(config.protocols);
  let candidates = tagged;

  if (acceptedProtocols.size < PROTOCOLS.length) {
    candidates = candidates.filter(t => {
      const scheme = (t.entry.split('://')[0] || 'http').toLowerCase();
      return acceptedProtocols.has(scheme as Protocol);
    });
  }

  if (isDebug) {
    const byProvider = new Map<string, number>();
    for (const t of tagged) byProvider.set(t.source, (byProvider.get(t.source) ?? 0) + 1);
    const breakdown = [...byProvider.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p}:${n}`).join(' ');
    console.log(`📋 ${tagged.length} carregados · ${candidates.length} candidatos (${config.protocols.join(',')})\n   fontes: ${breakdown}`);
  }

  if (isInitial) {
    // Filter to only new/never-tested proxies
    const existing = new Set(pool.getAll().map(e => e.proxy));
    candidates = candidates.filter(t => !existing.has(t.entry));
    if (candidates.length === 0) {
      console.log('📋 Nenhum proxy novo para testar.');
      return;
    }
  }

  // ── Testa em lotes de SCANNER_DEFAULTS.concurrency, todas simultaneamente ──
  // Cada proxy imprime resultado assim que termina — mostra concorrência real.

  const BATCH_SIZE = SCANNER_DEFAULTS.concurrency;
  let found = 0;
  const total = candidates.length;

  for (let i = 0; i < total; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(total / BATCH_SIZE);

    console.log(`\n═══ Lote ${batchNum}/${totalBatches} — ${batch.length} proxies (timeout: ${SCANNER_DEFAULTS.pingTimeoutMs / 1000}s) ═══`);

    const outcomes = await Promise.all(
      batch.map(async (candidate) => {
        const outcome = await testProxy({
          proxyStr: candidate.entry,
          isTestMode: false,
          includeCloud: !config.residentialOnly,
          acceptedProtocols,
          probeTimeoutMs: SCANNER_DEFAULTS.pingTimeoutMs,
        });

        if (outcome.passed) {
          const score = normalizeProxyPerformance({ ping: outcome.ping! }).score;
          pool.add({
            proxy: outcome.proxy,
            ping: outcome.ping!,
            score,
            isp: outcome.isp || 'Unknown',
            country: outcome.country || 'Unknown',
            isResidential: !outcome.isCloud,
            source: candidate.source,
          });
          found++;
        }

        // Mostra resultado individual — prints intercalados = concorrência visível
        const icon = outcome.passed ? '🟢' : '🔴';
        const detail = outcome.passed
          ? `✅ ${outcome.ping}ms · ${outcome.isp} · ${outcome.country} · ${candidate.source}`
          : `❌ ${outcome.reason}`;
        console.log(`  ${icon} ${outcome.proxy}  ${detail}`);

        return outcome;
      })
    );

    const batchPassed = outcomes.filter(o => o.passed).length;
    console.log(`  ── Lote ${batchNum}/${totalBatches}: ${batchPassed}/${batch.length} passaram`);
  }

  const stats = pool.getStats();
  if (isInitial) {
    console.log(`\n✅ Scan concluído: ${stats.alive}/${stats.total} proxies vivas`);
  } else {
    console.log(`📋 Background scan: ${stats.alive}/${stats.total} proxies vivas`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// OpenCode Zen — Teste com modelo real (paralelo, 20/s)
// ═════════════════════════════════════════════════════════════════════════════

export async function runOpenCodeZenTest(pool: ProxyPool): Promise<void> {
  const entries = pool.getAll();
  const alive = entries.filter(e => e.alive);
  if (alive.length === 0) {
    console.log('📡 OpenCode Zen: pool vazio, pulando teste.');
    return;
  }

  console.log(`\n═══ OpenCode Zen — ${alive.length} proxies (SSE, sem limite de concorrência) ═══`);

  const outcomes = await Promise.all(
    alive.map(async (entry) => {
      const result = await testProxyWithOpenCode(entry.proxy);
      const icon = result.passed ? '🟢' : '🔴';
      console.log(`  ${icon} ${entry.proxy}  ${result.passed ? '✅ modelo respondeu' : `❌ ${result.reason}`}`);
      if (!result.passed) pool.remove(entry.proxy);
      return result;
    })
  );

  const passed = outcomes.filter(o => o.passed).length;
  const failed = outcomes.filter(o => !o.passed).length;
  console.log(`📊 OpenCode Zen: ${passed}/${alive.length} passaram`);
  if (failed > 0) {
    console.log(`   Descartados:`);
    for (const o of outcomes) {
      if (!o.passed) console.log(`     🔴 ${o.proxy}  → ${o.reason}`);
    }
  }
}

interface OpenCodeResult {
  proxy: string;
  passed: boolean;
  reason: string;
  ping?: number;
}

async function testProxyWithOpenCode(proxyUrl: string): Promise<OpenCodeResult> {
  // SSE com stream=true: encerra no primeiro token da IA, sem esperar resposta completa
  // Timeout de 60s porque IA pode demorar pra iniciar a resposta
  for (let attempt = 0; attempt <= 1; attempt++) {
    let agent: SocksProxyAgent | undefined;

    try {
      agent = new SocksProxyAgent(proxyUrl, { timeout: 60_000, connectTimeout: 10_000 });
      const startedAt = performance.now();

      const result = await new Promise<OpenCodeResult>((resolve) => {
        let finished = false;
        const done = () => { finished = true; };

        const body = JSON.stringify({
          model: OPENCODE_ZEN.model,
          messages: [{ role: 'user', content: 'Reply with just the word: ok' }],
          stream: true,
          max_tokens: 10,
        });

        const req = https.request(`${OPENCODE_ZEN.baseUrl}/chat/completions`, {
          method: 'POST',
          agent,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${OPENCODE_ZEN.apiKey}`,
          },
        }, (res) => {
          if (res.statusCode === 429) { res.resume(); done(); resolve({ proxy: proxyUrl, passed: false, reason: 'rate limited (429)' }); return; }
          if (res.statusCode && res.statusCode >= 400) { res.resume(); done(); resolve({ proxy: proxyUrl, passed: false, reason: `HTTP ${res.statusCode}` }); return; }

          // SSE: first data event = first token streaming = proxy works
          res.once('data', () => {
            if (finished) return;
            done();
            const pingMs = Math.round(performance.now() - startedAt);
            req.destroy();
            resolve({ proxy: proxyUrl, passed: true, reason: 'passed', ping: pingMs });
          });
        });

        // 60s timeout: IA pode demorar até 1min para iniciar a resposta
        const timer = setTimeout(() => {
          if (finished) return;
          done(); req.destroy(); resolve({ proxy: proxyUrl, passed: false, reason: 'timeout (60s)' });
        }, 60_000);

        req.on('error', (err) => {
          if (finished) return;
          done(); clearTimeout(timer);
          resolve({ proxy: proxyUrl, passed: false, reason: `erro: ${err.message.slice(0, 100)}` });
        });

        req.on('close', () => {
          clearTimeout(timer);
          if (!finished) { done(); resolve({ proxy: proxyUrl, passed: false, reason: 'conexão fechada' }); }
        });

        req.write(body);
        req.end();
      });

      if (result.passed) return result;
      if (result.reason?.includes('429') && attempt < 1) continue;
      return result;
    } catch (e) {
      agent?.destroy();
      if (attempt < 1) continue;
      const msg = e instanceof Error ? e.message : String(e);
      return { proxy: proxyUrl, passed: false, reason: `erro: ${msg.slice(0, 100)}` };
    } finally {
      agent?.destroy();
    }
  }

  return { proxy: proxyUrl, passed: false, reason: 'excedeu tentativas' };
}

// ═════════════════════════════════════════════════════════════════════════════
// Health Check — Só conectividade TCP, nunca modelo
// ═════════════════════════════════════════════════════════════════════════════

export async function healthCheck(pool: ProxyPool): Promise<void> {
  const alive = pool.getAll().filter(e => e.alive);
  if (alive.length === 0) return;

  const limit = pLimit(20);
  let okCount = 0;

  await Promise.all(
    alive.map(entry =>
      limit(async () => {
        const ok = await checkProxyHealth(entry.proxy);
        if (ok) {
          okCount++;
          pool.resetFailures(entry.proxy);
        } else {
          pool.markDead(entry.proxy);
        }
      })
    )
  );

  const stats = pool.getStats();
  dashboard.setStats(stats.alive, stats.total);
  if (dashboard.enabled) {
    dashboard.event(`📡 Health: ${okCount}/${alive.length} OK · ${stats.alive}/${stats.total}`);
  } else {
    console.error(`[health] ${okCount}/${alive.length} OK · pool: ${stats.alive}/${stats.total} vivos`);
  }
}

async function checkProxyHealth(proxyUrl: string, timeoutMs = 10_000): Promise<boolean> {
  const protocol = (proxyUrl.split('://')[0] || 'socks5').toLowerCase();
  const { hostname, port } = parseProxyUrl(proxyUrl);

  const [tcpOk] = await Promise.all([
    new Promise<boolean>(resolve => {
      const sock = new net.Socket();
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; sock.destroy(); resolve(ok); } };

      sock.setTimeout(timeoutMs, () => done(false));
      sock.on('error', () => done(false));

      sock.on('connect', () => {
        if (protocol === 'socks5') {
          // SOCKS5 greeting → CONNECT to verify the proxy routes traffic
          sock.write(Buffer.from([0x05, 0x01, 0x00]));
          sock.once('data', (greeting) => {
            if (greeting.length < 2 || greeting[0] !== 0x05 || greeting[1] !== 0x00) {
              done(false);
              return;
            }
            // CONNECT to 1.1.1.1:80 — if proxy accepts, it's working
            const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x50]);
            sock.write(req);
            sock.once('data', (connResp) => {
              if (connResp.length < 2) { done(false); return; }
              done(connResp[1] === 0x00);
            });
          });
        } else if (protocol === 'socks4' || protocol === 'socks4a') {
          // SOCKS4 CONNECT to 1.1.1.1:80
          const req = Buffer.from([0x04, 0x01, 0x00, 0x50, 0x01, 0x01, 0x01, 0x01, 0x00]);
          sock.write(req);
          sock.once('data', (data) => {
            if (data.length < 2) { done(false); return; }
            done(data[0] === 0x00 && data[1] === 0x5a);
          });
        } else {
          // HTTP/HTTPS proxy: CONNECT to test the proxy relays
          const target = '1.1.1.1:80';
          sock.write(Buffer.from(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
          sock.once('data', (data) => {
            const resp = data.toString('ascii');
            done(resp.startsWith('HTTP/1.') && (resp.includes(' 200 ') || resp.includes(' 2')));
          });
        }
      });

      sock.on('close', () => done(false));

      sock.connect(port, hostname);
    }),
  ]);

  // If TCP check failed, no need for HTTPS probe
  if (!tcpOk) return false;

  // ── HTTPS Reachability: test proxy can reach real-world HTTPS sites ──
  // Both web.whatsapp.com and api.ipify.org must respond.
  try {
    const httpsConn = createConnector(proxyUrl, true, timeoutMs);
    if (!httpsConn) return tcpOk; // unsupported protocol — skip
    try {
      const [whatsappOk, ipifyOk] = await Promise.all([
        httpsConn.fetch('https://web.whatsapp.com', { signal: AbortSignal.timeout(4_000) }).then(r => r.ok).catch(() => false),
        httpsConn.fetch('https://api.ipify.org', { signal: AbortSignal.timeout(4_000) }).then(r => r.ok).catch(() => false),
      ]);
      return whatsappOk && ipifyOk;
    } finally {
      httpsConn.close();
    }
  } catch {
    return false;
  }
}

function parseProxyUrl(url: string): { hostname: string; port: number } {
  // Usa [^:]+ em vez de [a-zA-Z]+ porque listas de proxy podem conter
  // homoglifos Unicode no scheme (ex: Cyrillic 'ѕ' em vez de 's').
  // Isso quebra [a-zA-Z] mas [^:]+ casa qualquer sequence antes de ://
  const withoutScheme = url.replace(/^[^:]+:\/\//, '');
  const [host, portStr] = withoutScheme.split(':');
  let port = parseInt(portStr || '1080', 10);
  if (isNaN(port) || port < 1 || port > 65535) port = 1080;
  return { hostname: host, port };
}

// ═════════════════════════════════════════════════════════════════════════════
// SOCKS5 Server — Handshake + forwarding via pool
// ═════════════════════════════════════════════════════════════════════════════

const SOCKS5_VERSION = 0x05;
const SOCKS5_CMD_CONNECT = 0x01;
const SOCKS5_ATYP_IPV4 = 0x01;
const SOCKS5_ATYP_DOMAIN = 0x03;
const SOCKS5_ATYP_IPV6 = 0x04;
const SOCKS5_REP_SUCCESS = 0x00;
const SOCKS5_REP_GENERAL = 0x01;

// ── Auth (RFC 1929) — sempre ativa. Creds default ou via env vars PROXY_USER / PROXY_PASS ──
const SOCKS5_METHOD_USER_PASS = 0x02;
const SOCKS5_METHOD_NO_ACCEPTABLE = 0xFF;

// Auth default (RFC 1929): usada quando PROXY_USER/PROXY_PASS não setados.
// Fácil de lembrar, mas não-trivial o suficiente pra scanner casual.
const DEFAULT_AUTH_USER = 'opencode';
const DEFAULT_AUTH_PASS = 'zen2026';

function getAuthCredentials(): { user: string; pass: string } {
  const user = process.env.PROXY_USER ?? DEFAULT_AUTH_USER;
  const pass = process.env.PROXY_PASS ?? DEFAULT_AUTH_PASS;
  return { user, pass };
}

function doUserPassAuth(buf: Buffer): boolean {
  // RFC 1929: VER(1=0x01) ULEN(1) UNAME(ULEN) PLEN(1) PASSWD(PLEN)
  // Layout: [VER, ULEN, ...UNAME(ulen), PLEN, ...PASSWD(plen)]
  // Tamanho mínimo = 2 + ulen + 1 + plen
  if (buf.length < 2 || buf[0] !== 0x01) return false;
  const ulen = buf[1];
  // Precisa pelo menos: VER(1) + ULEN(1) + UNAME(ulen) + PLEN(1) = 2 + ulen + 1
  if (buf.length < 2 + ulen + 1) return false;
  const user = buf.subarray(2, 2 + ulen).toString('utf8');
  const plen = buf[2 + ulen];
  // Precisa: VER(1) + ULEN(1) + UNAME(ulen) + PLEN(1) + PASSWD(plen) = 2 + ulen + 1 + plen
  if (buf.length < 2 + ulen + 1 + plen) return false;
  const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
  const creds = getAuthCredentials();
  if (!creds) return false;
  // constant-time compare evita timing attack
  const userOk = user.length === creds.user.length && timingSafeEqual(user, creds.user);
  const passOk = pass.length === creds.pass.length && timingSafeEqual(pass, creds.pass);
  return userOk && passOk;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const activeSockets = new Set<net.Socket>();

export function startServer(pool: ProxyPool, port = 1080): net.Server {
  const server = net.createServer((clientSock) => {
    activeSockets.add(clientSock);
    const connId = ++connSeq;
    const connStartedAt = Date.now();

    clientSock.once('data', async (handshake: Buffer) => {
      if (handshake.length < 3 || handshake[0] !== SOCKS5_VERSION) {
        clientSock.destroy();
        activeSockets.delete(clientSock);
        return;
      }

      addConnEvent({ connId, ts: Date.now(), type: 'connect' });

      // ── Method negotiation (RFC 1928 + 1929) ──
      // Auth sempre exigida (creds default ou via env)
      // Checa se cliente oferece user/pass (0x02) entre métodos
      const nmethods = handshake[1];
      const methods = handshake.subarray(2, 2 + nmethods);
      const offersUserPass = methods.includes(SOCKS5_METHOD_USER_PASS);

      if (!offersUserPass) {
        // Nenhum método aceitável
        clientSock.write(Buffer.from([SOCKS5_VERSION, SOCKS5_METHOD_NO_ACCEPTABLE]));
        clientSock.destroy();
        activeSockets.delete(clientSock);
        return;
      }

      // Seleciona user/pass
      clientSock.write(Buffer.from([SOCKS5_VERSION, SOCKS5_METHOD_USER_PASS]));

      // Próximo pacote = sub-negociação user/pass (RFC 1929)
      clientSock.once('data', async (authBuf: Buffer) => {
        if (!doUserPassAuth(authBuf)) {
          // Resposta auth: VER(0x01) STATUS(0x01=failed)
          clientSock.write(Buffer.from([0x01, 0x01]));
          clientSock.destroy();
          activeSockets.delete(clientSock);
          return;
        }
        // Auth OK: VER(0x01) STATUS(0x00=success)
        clientSock.write(Buffer.from([0x01, 0x00]));
        handleConnectRequest(clientSock, connId, connStartedAt, pool);
      });
    });

    clientSock.on('error', () => {
      activeSockets.delete(clientSock);
    });
    clientSock.on('close', () => {
      const elapsed = Date.now() - connStartedAt;
      const up = clientSock.bytesRead;
      const down = clientSock.bytesWritten;
      addConnEvent({ connId, ts: Date.now(), type: 'close', ms: elapsed, upBytes: up, downBytes: down });
      dashboard.setConnBytes(connId, up, down);
      activeSockets.delete(clientSock);
    });
  });

  dashboard.enable();
  server.listen(port, () => {
    const stats = pool.getStats();
    dashboard.setStats(stats.alive, stats.total);
    const creds = getAuthCredentials();
    const isDefault = creds.user === DEFAULT_AUTH_USER && creds.pass === DEFAULT_AUTH_PASS;
    const authInfo = ` · 🔒 auth ${creds.user}${isDefault ? ' (default)' : ''}`;
    if (dashboard.enabled) {
      dashboard.event(`🔁 SOCKS5 :${port}${authInfo} · 🔗 ${stats.alive}/${stats.total}`);
    } else {
      console.log(`\n🔁 SOCKS5 server ouvindo em :${port}${authInfo}`);
      console.log(`📊 Pool: ${stats.alive} proxies vivas, ${stats.total} no total`);
    }
  });

  server.on('error', (err) => {
    if (dashboard.enabled) dashboard.event(`❌ Server error: ${err.message}`);
    else console.error(`❌ Server error: ${err.message}`);
  });

  return server;
}

// ── CONNECT request handler — extrai pós-auth/no-auth ──
// Lê request SOCKS5, escolhe proxy do pool, faz fallback direto se necessário.
async function handleConnectRequest(
  clientSock: net.Socket,
  connId: number,
  connStartedAt: number,
  pool: ProxyPool,
): Promise<void> {
  clientSock.once('data', async (request: Buffer) => {
    if (request.length < 7) {
      sendReply(clientSock, SOCKS5_REP_GENERAL);
      return;
    }

    const cmd = request[1];
    if (cmd !== SOCKS5_CMD_CONNECT) {
      sendReply(clientSock, SOCKS5_REP_GENERAL);
      return;
    }

    const targetHost = readTargetHost(request);
    const targetPort = request.readUInt16BE(request.length - 2);

    if (!targetHost) {
      sendReply(clientSock, SOCKS5_REP_GENERAL);
      return;
    }

    const targetStr = `${targetHost}:${targetPort}`;
    addConnEvent({ connId, ts: Date.now(), type: 'target', target: targetStr });

    const MAX_PROXY_RETRIES = 3;
    let proxyUrl = pool.next();
    let retries = 0;
    const tried = new Set<string>();
    let connected = false;

    while (proxyUrl && retries < MAX_PROXY_RETRIES) {
      if (tried.has(proxyUrl)) break; // já tentou todos
      tried.add(proxyUrl);
      retries++;

      addConnEvent({ connId, ts: Date.now(), type: 'proxy_try', proxy: proxyUrl });

      try {
        const upstream = await proxyConnect(proxyUrl, targetHost, targetPort, 10_000);
        sendReply(clientSock, SOCKS5_REP_SUCCESS);
        forwardSockets(clientSock, upstream);
        pool.resetFailures(proxyUrl);
        const elapsed = Date.now() - connStartedAt;
        addConnEvent({ connId, ts: Date.now(), type: 'proxy_ok', proxy: proxyUrl, ms: elapsed });
        const source = pool.getEntry(proxyUrl)?.source;
        dashboard.push({ connId, target: targetStr, proxy: proxyUrl, source, ok: true, isDirect: false, ms: elapsed });
        connected = true;
        break;
      } catch (err) {
        const elapsed = Date.now() - connStartedAt;
        addConnEvent({ connId, ts: Date.now(), type: 'proxy_fail', proxy: proxyUrl!, error: (err as Error).message, ms: elapsed });
        pool.markDead(proxyUrl!);
        proxyUrl = pool.next();
      }
    }

    if (!connected) {
      // Nenhum proxy funcionou — fallback direto
      addConnEvent({ connId, ts: Date.now(), type: 'direct', target: targetStr });
      const direct = new net.Socket();
      try {
        await connectSocket(direct, targetHost, targetPort);
        sendReply(clientSock, SOCKS5_REP_SUCCESS);
        forwardSockets(clientSock, direct);
        const elapsed = Date.now() - connStartedAt;
        addConnEvent({ connId, ts: Date.now(), type: 'direct_ok', ms: elapsed });
        dashboard.push({ connId, target: targetStr, proxy: null, ok: true, isDirect: true, ms: elapsed });
      } catch {
        sendReply(clientSock, SOCKS5_REP_GENERAL);
        clientSock.destroy();
        const elapsed = Date.now() - connStartedAt;
        addConnEvent({ connId, ts: Date.now(), type: 'direct_fail', ms: elapsed });
        dashboard.push({ connId, target: targetStr, proxy: null, ok: false, isDirect: true, ms: elapsed, error: 'failed' });
      }
    }
  });
}

async function proxyConnect(proxyUrl: string, targetHost: string, targetPort: number, timeout = 10_000): Promise<net.Socket> {
  const { hostname, port } = parseProxyUrl(proxyUrl);
  const protocol = proxyUrl.split('://')[0]?.toLowerCase() || '';

  if (protocol === 'socks5') {
    const result = await SocksClient.createConnection({
      proxy: { host: hostname, port, type: 5 },
      command: 'connect',
      destination: { host: targetHost, port: targetPort },
      timeout,
    });
    return result.socket;
  }

  if (protocol === 'socks4' || protocol === 'socks4a') {
    const result = await SocksClient.createConnection({
      proxy: { host: hostname, port, type: 4 },
      command: 'connect',
      destination: { host: targetHost, port: targetPort },
      timeout,
    });
    return result.socket;
  }

  // HTTP / HTTPS proxy: CONNECT method
  const sock = new net.Socket();
  await new Promise<void>((resolve, reject) => {
    sock.setTimeout(timeout, () => { sock.destroy(); reject(new Error('timeout')); });
    sock.on('error', reject);
    sock.connect(port, hostname, () => {
      sock.write(Buffer.from(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`));
      sock.once('data', (data) => {
        const resp = data.toString('ascii');
        if (resp.startsWith('HTTP/1.') && (resp.includes(' 200 ') || resp.includes(' 2'))) {
          resolve();
        } else {
          reject(new Error(`HTTP CONNECT rejeitado: ${resp.slice(0, 50)}`));
        }
      });
    });
  });
  return sock;
}

function connectSocket(sock: net.Socket, host: string, port: number, timeout = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    sock.setTimeout(timeout);
    sock.on('connect', () => {
      sock.setTimeout(0);
      resolve();
    });
    sock.on('error', reject);
    sock.on('timeout', () => {
      sock.destroy();
      reject(new Error('timeout'));
    });
    sock.connect(port, host);
  });
}

function sendReply(sock: net.Socket, rep: number): void {
  // SOCKS5 reply: version, reply, reserved, atyp, bnd.addr (0.0.0.0), bnd.port (0)
  sock.write(Buffer.from([SOCKS5_VERSION, rep, 0x00, SOCKS5_ATYP_IPV4, 0, 0, 0, 0, 0, 0]));
}

function readTargetHost(request: Buffer): string | null {
  const atyp = request[3];
  let hostLen: number;
  let hostStart: number;

  if (atyp === SOCKS5_ATYP_IPV4) {
    hostLen = 4;
    hostStart = 4;
  } else if (atyp === SOCKS5_ATYP_IPV6) {
    hostLen = 16;
    hostStart = 4;
  } else if (atyp === SOCKS5_ATYP_DOMAIN) {
    hostLen = request[4];
    hostStart = 5;
  } else {
    return null;
  }

  const addrSlice = request.subarray(hostStart, hostStart + hostLen);
  if (hostStart + hostLen > request.length) return null;

  if (atyp === SOCKS5_ATYP_IPV4) {
    return `${addrSlice[0]}.${addrSlice[1]}.${addrSlice[2]}.${addrSlice[3]}`;
  }

  if (atyp === SOCKS5_ATYP_IPV6) {
    const parts: string[] = [];
    for (let i = 0; i < 8; i++) {
      parts.push(addrSlice.readUInt16BE(i * 2).toString(16));
    }
    return `[${parts.join(':')}]`;
  }

  return addrSlice.toString('utf8');
}

function forwardSockets(a: net.Socket, b: net.Socket): void {
  const destroy = () => {
    a.destroy(); b.destroy();
  };
  a.on('error', destroy);
  b.on('error', destroy);
  a.on('close', destroy);
  b.on('close', destroy);
  a.pipe(b);
  b.pipe(a);
}

// ═════════════════════════════════════════════════════════════════════════════
// Background Scan
// ═════════════════════════════════════════════════════════════════════════════

export async function backgroundScan(config: WizardConfig, pool: ProxyPool): Promise<void> {
  if (dashboard.enabled) dashboard.event('🔍 Background scan...');
  else console.error('[bgscan] Iniciando scan em background...');
  await runScan(config, pool, false);
  const stats = pool.getStats();
  dashboard.setStats(stats.alive, stats.total);
  if (dashboard.enabled) dashboard.event(`🔍 Scan done: ${stats.alive}/${stats.total}`);
  else console.error(`[bgscan] Pool: ${stats.alive}/${stats.total}`);
}

// ═════════════════════════════════════════════════════════════════════════════
// OpenCode Cycle — qualidade contínua + rescan on-demand
// ═════════════════════════════════════════════════════════════════════════════

export async function openCodeCycle(cfg: WizardConfig, pool: ProxyPool): Promise<void> {
  const before = pool.getAliveCount();
  if (before === 0) {
    console.error('[opencode] Pool vazia — acionando rescan...');
    await backgroundScan(cfg, pool);
    return;
  }

  await runOpenCodeZenTest(pool);
  const after = pool.getAliveCount();

  // ponytail: rescan on-demand se pool degradou muito
  if (after < 2 || (before > 5 && after < before * 0.3)) {
    console.error(`[opencode] Pool degradou (${before}→${after}) — acionando rescan...`);
    await backgroundScan(cfg, pool);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Main
// ═════════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  const cfg = await runWizard();
  const validated = validateWizardConfig(cfg);
  if (!validated.valid) {
    console.error(`❌ Configuração inválida: ${validated.error}`);
    process.exit(1);
  }

  const pool = createPool();

  // Phase 1: Scan inicial
  await runScan(cfg, pool, true);

  if (pool.getAliveCount() === 0) {
    console.error('\n⚠️  Nenhuma proxy encontrada. Verificando em 30s...');
    // Retry once
    await new Promise(r => setTimeout(r, 30_000));
    await runScan(cfg, pool, true);
  }

  if (pool.getAliveCount() === 0) {
    console.error('\n❌ Nenhuma proxy encontrada após retry. Iniciando server com fallback direto.');
  }

  // Phase 2: Start SOCKS5 server
  const server = startServer(pool, cfg.port);

  // Phase 3: Runtime — health check + [opencode/scan]
  const CHECK_INTERVAL = Number(process.env.CHECK_INTERVAL) || 60_000;

  setInterval(() => healthCheck(pool), CHECK_INTERVAL);

  if (cfg.testOpenCodeZen) {
    const OC_INTERVAL = Math.max(CHECK_INTERVAL * 3, 180_000);
    setInterval(() => openCodeCycle(cfg, pool), OC_INTERVAL);
    openCodeCycle(cfg, pool); // first cycle imediato
    if (dashboard.enabled) dashboard.event(`🔧 Health: ${CHECK_INTERVAL / 1000}s · OpenCode: ${OC_INTERVAL / 1000}s`);
    else console.log(`\n🔧 Health check a cada ${CHECK_INTERVAL / 1000}s, OpenCode a cada ${OC_INTERVAL / 1000}s`);
  } else {
    const SCAN_INTERVAL = Number(process.env.SCAN_INTERVAL) || 600_000;
    setInterval(() => backgroundScan(cfg, pool), SCAN_INTERVAL);
    if (dashboard.enabled) dashboard.event(`🔧 Health: ${CHECK_INTERVAL / 1000}s · Scan: ${SCAN_INTERVAL / 1000}s`);
    else console.log(`\n🔧 Health check a cada ${CHECK_INTERVAL / 1000}s, scan a cada ${SCAN_INTERVAL / 1000}s`);
  }

  const shutdown = () => {
    dashboard.destroy();
    for (const sock of activeSockets) sock.destroy();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ═════════════════════════════════════════════════════════════════════════════
// Auto Mode — Pula wizard, roda socks5 + OpenCode Zen, timeout 30s
// ═════════════════════════════════════════════════════════════════════════════

async function mainAuto(): Promise<void> {
  const cfg: WizardConfig = { protocols: ['socks5'], residentialOnly: false, testOpenCodeZen: true };
  const pool = createPool();

  console.log('🚀 Modo auto: socks5 + OpenCode Zen (timeout 90s)');

  // ponytail: 90s ceiling — scan of ~2k proxies needs time
  const timer = setTimeout(() => {
    console.error('\n⏱️ Timeout 90s — finalizando auto mode.');
    process.exit(0);
  }, 90_000);

  await runScan(cfg, pool, true);

  if (pool.getAliveCount() > 0 && cfg.testOpenCodeZen) {
    await runOpenCodeZenTest(pool);
  }

  clearTimeout(timer);
  console.log(`\n📊 Auto mode concluído: ${pool.getStats().alive}/${pool.getStats().total} proxies vivas`);
  process.exit(0);
}

// Only run main when executed directly (not when imported by tests)
const isDirectRun = process.argv[1]?.endsWith('proxy-unified.js') || process.argv[1]?.endsWith('proxy-unified.ts');
if (isDirectRun) {
  if (process.argv.includes('--auto')) {
    mainAuto();
  } else {
    main();
  }
}
