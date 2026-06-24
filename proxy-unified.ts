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
import { promisify } from 'node:util';
import pLimit from 'p-limit';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { PROTOCOLS, PROTOCOL_LABELS, PROXY_SOURCE_URLS, OPENCODE_ZEN, SCANNER_DEFAULTS, type Protocol } from './proxy-config.js';
import { fetchProxySources, testProxy, createConnector } from './proxy-scanner.js';
import { normalizeProxySourceEntries } from './proxy-source.js';
import { normalizeProxyPerformance } from './proxy-scoring.js';

// ═════════════════════════════════════════════════════════════════════════════
// Types
// ═════════════════════════════════════════════════════════════════════════════

export interface WizardConfig {
  protocols: Protocol[];
  residentialOnly: boolean;
  testOpenCodeZen: boolean;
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
  getAliveCount: () => number;
  getStats: () => PoolStats;
  markDead: (proxyUrl: string) => void;
  resetFailures: (proxyUrl: string) => void;
}

// ═════════════════════════════════════════════════════════════════════════════
// ProxyPool — In-memory pool with score-weighted + anti-repetição
// ═════════════════════════════════════════════════════════════════════════════

const POOL_COOLDOWN_MS = 15_000;

export function createPool(opts?: PoolOptions): ProxyPool {
  const cooldownMs = opts?.cooldownMs ?? POOL_COOLDOWN_MS;
  const entries: PoolEntry[] = [];

  /** Recalculate score factoring in stability (consecutive failures). */
  function recalcScore(entry: PoolEntry): void {
    const baseScore = normalizeProxyPerformance({ ping: entry.ping }).score;
    const stabilityPenalty = Math.min(entry.consecutiveFailures * 10, 50);
    entry.score = Math.max(0, baseScore - stabilityPenalty);
  }

  function add(raw: PoolEntryInput): void {
    const existing = entries.find(e => e.proxy === raw.proxy);
    if (existing) {
      if (raw.ping < existing.ping) existing.ping = raw.ping;
      existing.score = raw.score ?? normalizeProxyPerformance({ ping: raw.ping }).score;
      existing.isp = raw.isp;
      existing.country = raw.country;
      existing.isResidential = raw.isResidential;
      recalcScore(existing);
      entries.sort((a, b) => b.score - a.score);
      return;
    }
    const score = raw.score ?? normalizeProxyPerformance({ ping: raw.ping }).score;
    entries.push({ ...raw, score, alive: true, consecutiveFailures: 0, lastUsedAt: 0 });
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
      // ponytail: pick best cooled entry — greedy but correct
      cooled[0].lastUsedAt = now;
      return cooled[0].proxy;
    }

    // All on cooldown — pick least recently used
    alive.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    alive[0].lastUsedAt = now;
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
    if (entry.consecutiveFailures >= 3) entry.alive = false;
  }

  function resetFailures(proxyUrl: string): void {
    const entry = entries.find(e => e.proxy === proxyUrl);
    if (!entry) return;
    entry.consecutiveFailures = 0;
    entry.alive = true;
    recalcScore(entry);
  }

  return { add, remove, next, getAll, getAliveCount, getStats, markDead, resetFailures };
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

  p.note(
    `Protocolos:       ${protocolValues.join(', ')}\n` +
    `Residenciais?     ${residentialOnly ? 'Sim' : 'Não'}\n` +
    `OpenCode Zen?     ${testOpenCodeZen ? 'Sim (one-time)' : 'Não'}`,
    'Resumo',
  );

  return { protocols: protocolValues, residentialOnly, testOpenCodeZen };
}

// ═════════════════════════════════════════════════════════════════════════════
// Scan — Worker pool com probe completo
// ═════════════════════════════════════════════════════════════════════════════

export async function runScan(config: WizardConfig, pool: ProxyPool, isInitial = false): Promise<void> {
  const isDebug = isInitial;

  console.log(`\n📡 Baixando listas de proxies...`);
  let rawSources: string[];
  try {
    rawSources = await fetchProxySources();
  } catch (e) {
    if (isInitial) {
      console.error(`❌ Erro ao carregar listas: ${(e as Error).message}`);
      return;
    }
    return;
  }

  const parsed = normalizeProxySourceEntries(rawSources.join('\n'));
  const acceptedProtocols = new Set(config.protocols);
  let candidates = parsed;

  if (acceptedProtocols.size < PROTOCOLS.length) {
    candidates = parsed.filter(p => {
      const scheme = (p.split('://')[0] || 'http').toLowerCase();
      return acceptedProtocols.has(scheme as Protocol);
    });
  }

  if (isDebug) console.log(`📋 ${parsed.length} carregados, ${candidates.length} candidatos (${config.protocols.join(',')})`);

  if (isInitial) {
    // Filter to only new/never-tested proxies
    const existing = new Set(pool.getAll().map(e => e.proxy));
    candidates = candidates.filter(p => !existing.has(p));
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
      batch.map(async (proxyStr) => {
        const outcome = await testProxy({
          proxyStr,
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
          });
          found++;
        }

        // Mostra resultado individual — prints intercalados = concorrência visível
        const icon = outcome.passed ? '🟢' : '🔴';
        const detail = outcome.passed
          ? `✅ ${outcome.ping}ms · ${outcome.isp} · ${outcome.country}`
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
// OpenCode Zen — Teste one-time com modelo real (paralelo, 100/s)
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
      if (!result.passed) pool.markDead(entry.proxy);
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
        const ok = await tcpConnect(entry.proxy);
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
  console.error(`[health] ${okCount}/${alive.length} OK · pool: ${stats.alive}/${stats.total} vivos`);
}

async function tcpConnect(proxyUrl: string, timeoutMs = 5_000): Promise<boolean> {
  try {
    const { hostname, port } = parseProxyUrl(proxyUrl);
    const sock = new net.Socket();
    const connect = promisify(sock.connect.bind(sock));
    sock.setTimeout(timeoutMs);

    await connect(port, hostname);
    sock.destroy();
    return true;
  } catch {
    return false;
  }
}

function parseProxyUrl(url: string): { hostname: string; port: number } {
  const withoutScheme = url.replace(/^[a-zA-Z]+:\/\//, '');
  const [host, portStr] = withoutScheme.split(':');
  return { hostname: host, port: parseInt(portStr || '1080', 10) };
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

const activeSockets = new Set<net.Socket>();

export function startServer(pool: ProxyPool, port = 1080): net.Server {
  const server = net.createServer((clientSock) => {
    activeSockets.add(clientSock);

    clientSock.once('data', async (handshake: Buffer) => {
      if (handshake.length < 3 || handshake[0] !== SOCKS5_VERSION) {
        clientSock.destroy();
        activeSockets.delete(clientSock);
        return;
      }

      // Respond: no auth
      clientSock.write(Buffer.from([SOCKS5_VERSION, 0x00]));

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

        const proxyUrl = pool.next();
        if (!proxyUrl) {
          // Fallback direto
          console.error(`[rotator] fallback direto: ${targetHost}:${targetPort}`);
          const direct = new net.Socket();
          try {
            await connectSocket(direct, targetHost, targetPort);
            sendReply(clientSock, SOCKS5_REP_SUCCESS);
            forwardSockets(clientSock, direct);
          } catch {
            sendReply(clientSock, SOCKS5_REP_GENERAL);
            clientSock.destroy();
          }
          return;
        }

        try {
          const upstream = await socks5Connect(proxyUrl, targetHost, targetPort);
          sendReply(clientSock, SOCKS5_REP_SUCCESS);
          forwardSockets(clientSock, upstream);
        } catch {
          sendReply(clientSock, SOCKS5_REP_GENERAL);
          clientSock.destroy();
        }
      });
    });

    clientSock.on('error', () => {
      activeSockets.delete(clientSock);
    });
    clientSock.on('close', () => {
      activeSockets.delete(clientSock);
    });
  });

  server.listen(port, () => {
    console.log(`\n🔁 SOCKS5 server ouvindo em :${port}`);
    const stats = pool.getStats();
    console.log(`📊 Pool: ${stats.alive} proxies vivas, ${stats.total} no total`);
  });

  server.on('error', (err) => {
    console.error(`❌ Server error: ${err.message}`);
  });

  return server;
}

async function socks5Connect(proxyUrl: string, targetHost: string, targetPort: number): Promise<net.Socket> {
  const { hostname, port } = parseProxyUrl(proxyUrl);
  const sock = new net.Socket();

  await connectSocket(sock, hostname, port);

  // SOCKS5 handshake with upstream
  await socks5Handshake(sock);

  // Send connect request
  const req = buildConnectRequest(targetHost, targetPort);
  sock.write(req);

  // Read reply
  const rep = await readExact(sock, 5);
  if (rep[1] !== SOCKS5_REP_SUCCESS) {
    sock.destroy();
    throw new Error(`upstream rejected: 0x${rep[1].toString(16)}`);
  }

  // Read BND.ADDR (variable length)
  const atyp = rep[3];
  let addrLen = 4; // IPv4
  if (atyp === SOCKS5_ATYP_IPV6) addrLen = 16;
  else if (atyp === SOCKS5_ATYP_DOMAIN) addrLen = rep[4] + 1;

  const remaining = addrLen - 1; // we already read the 1st byte of addr
  if (remaining > 0) await readExact(sock, remaining);
  await readExact(sock, 2); // BND.PORT

  return sock;
}

async function socks5Handshake(sock: net.Socket): Promise<void> {
  // Client greeting: version, 1 method, no auth
  sock.write(Buffer.from([SOCKS5_VERSION, 0x01, 0x00]));
  const resp = await readExact(sock, 2);
  if (resp[0] !== SOCKS5_VERSION || resp[1] !== 0x00) {
    sock.destroy();
    throw new Error('SOCKS5 handshake failed');
  }
}

function buildConnectRequest(host: string, port: number): Buffer {
  const isIPv6 = host.includes(':');
  let atyp: number;
  let addrBytes: Buffer;

  if (isIPv6) {
    atyp = SOCKS5_ATYP_IPV6;
    addrBytes = Buffer.from(host.split(':').map(s => parseInt(s, 16)));
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    atyp = SOCKS5_ATYP_IPV4;
    addrBytes = Buffer.from(host.split('.').map(Number));
  } else {
    atyp = SOCKS5_ATYP_DOMAIN;
    addrBytes = Buffer.from(host, 'utf8');
  }

  const header = Buffer.from([SOCKS5_VERSION, SOCKS5_CMD_CONNECT, 0x00, atyp]);
  const addrField = atyp === SOCKS5_ATYP_DOMAIN
    ? Buffer.concat([Buffer.from([addrBytes.length]), addrBytes])
    : addrBytes;
  const portField = Buffer.alloc(2);
  portField.writeUInt16BE(port);

  return Buffer.concat([header, addrField, portField]);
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

function readExact(sock: net.Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let remaining = length;

    sock.on('data', function onData(chunk: Buffer) {
      chunks.push(chunk);
      remaining -= chunk.length;
      if (remaining <= 0) {
        sock.removeListener('data', onData);
        resolve(Buffer.concat(chunks));
      }
    });
    sock.on('error', reject);
    sock.on('close', () => reject(new Error('connection closed')));

    // If socket was already readable
    const read = sock.read(length);
    if (read && read.length >= length) {
      sock.removeListener('data', onData);
      resolve(read.subarray(0, length));
    }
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

  if (atyp === SOCKS5_ATYP_IPV4 || atyp === SOCKS5_ATYP_IPV6) {
    // ponytail: DOMAIN type only for now, add IPv4/IPv6 if needed
    return null;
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
  console.error('[bgscan] Iniciando scan em background...');
  await runScan(config, pool, false);
  console.error(`[bgscan] Pool: ${pool.getStats().alive}/${pool.getStats().total}`);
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

  // Phase 2: OpenCode Zen (one-time)
  if (cfg.testOpenCodeZen && pool.getAliveCount() > 0) {
    await runOpenCodeZenTest(pool);
  }

  // Phase 3: Start SOCKS5 server
  const server = startServer(pool, Number(process.env.PORT) || 1080);

  // Phase 4: Runtime — health check + background scan
  const CHECK_INTERVAL = Number(process.env.CHECK_INTERVAL) || 30_000;
  const SCAN_INTERVAL = Number(process.env.SCAN_INTERVAL) || 600_000;

  setInterval(() => healthCheck(pool), CHECK_INTERVAL);
  setInterval(() => backgroundScan(cfg, pool), SCAN_INTERVAL);

  console.log(`\n🔧 Health check a cada ${CHECK_INTERVAL / 1000}s, scan a cada ${SCAN_INTERVAL / 1000}s`);

  const shutdown = () => {
    console.error('\n[rotator] desligando...');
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
