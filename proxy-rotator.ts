/**
 * proxy-rotator.ts — SOCKS5 rotating proxy server with self-contained scan cycle.
 *
 * Fetches free proxy lists from CDN, tests them, maintains a pool of alive SOCKS5
 * upstreams in memory, and rotates through them for each inbound connection.
 * Falls back to direct TCP when no upstream is alive.
 *
 * Environment variables:
 *   PORT            — SOCKS5 listen port (default: 1080)
 *   CHECK_INTERVAL  — health-check interval in ms (default: 30_000)
 *   SCAN_INTERVAL   — full scan cycle in ms (default: 600_000 = 10 min)
 *   CONCURRENCY     — parallel tests during scan (default: 50)
 *   CONNECT_TIMEOUT — socket/connect timeout in ms (default: 5_000)
 */

import net from 'node:net';
import pLimit from 'p-limit';
import { fetchProxySources } from './proxy-scanner.js';

// ponytail: single-file, no classes, functional style matching the codebase.

// ── Config ──────────────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT) || 1080;
const CHECK_INTERVAL = Number(process.env.CHECK_INTERVAL) || 30_000;
const SCAN_INTERVAL = Number(process.env.SCAN_INTERVAL) || 600_000;
const CONCURRENCY = Number(process.env.CONCURRENCY) || 50;
const CONNECT_TIMEOUT = Number(process.env.CONNECT_TIMEOUT) || 5_000;

// ── Types ───────────────────────────────────────────────────────────────────────
interface UpstreamProxy {
  proxy: string;
  host: string;
  port: number;
  username: string | undefined;
  password: string | undefined;
  alive: boolean;
  consecutiveFailures: number;
  ping: number;
}

// ── State ───────────────────────────────────────────────────────────────────────
let pool: UpstreamProxy[] = [];
const activeSockets = new Set<net.Socket>();

// ── SOCKS5 primitives (RFC 1928) ────────────────────────────────────────────────

/** Encode target address in SOCKS5 ATYP=domain format (0x03). */
function socks5Addr(host: string, port: number): Buffer {
  const hb = Buffer.from(host, 'utf8');
  const pb = Buffer.alloc(2);
  pb.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0x03, hb.length]), hb, pb]);
}

/**
 * Perform SOCKS5 CONNECT handshake over an already-connected socket.
 * Supports no-auth (0x00) and username/password (0x02, RFC 1929).
 * Resolves `true` when CONNECT succeeds (socket is ready for relay).
 *
 * Uses `once()` per step to avoid edge cases where persistent `on('data')`
 * listeners can miss or misorder responses under concurrency.
 */
function socks5Connect(
  sock: net.Socket,
  host: string,
  port: number,
  timeout: number = CONNECT_TIMEOUT,
  username?: string,
  password?: string,
): Promise<boolean> {
  return new Promise(resolve => {
    const onTimeout = () => { cleanup(); resolve(false); };
    const timer = setTimeout(onTimeout, timeout);
    let done = false;

    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener('error', onSocketError);
    };
    const onSocketError = () => { cleanup(); resolve(false); };
    sock.on('error', onSocketError);

    // Step 1: auth negotiation
    if (username) {
      sock.write(Buffer.from([0x05, 0x01, 0x02])); // user/pass method
    } else {
      sock.write(Buffer.from([0x05, 0x01, 0x00])); // no-auth
    }

    sock.once('data', function onAuth(data: Buffer) {
      if (done) return;
      if (data.length < 2 || data[0] !== 0x05) { cleanup(); resolve(false); return; }

      if (data[1] === 0x00) {
        // no-auth accepted → proceed to CONNECT
        sendConnect();
        return;
      }

      if (data[1] === 0x02 && username) {
        // server wants user/pass (RFC 1929)
        const ub = Buffer.from(username, 'utf8');
        const pb = Buffer.from(password ?? '', 'utf8');
        sock.write(Buffer.concat([Buffer.from([0x01, ub.length]), ub, Buffer.from([pb.length]), pb]));

        sock.once('data', function onAuthResult(ar: Buffer) {
          if (done) return;
          if (ar.length < 2 || ar[0] !== 0x01 || ar[1] !== 0x00) {
            cleanup(); resolve(false);
            return;
          }
          sendConnect();
        });
        return;
      }

      cleanup();
      resolve(false);
    });

    function sendConnect() {
      const addr = socks5Addr(host, port);
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr]));

      sock.once('data', function onConnect(data: Buffer) {
        if (done) return;
        if (data.length < 4) { cleanup(); resolve(false); return; } // header: ver+rep+rsv+atyp
        const atyp = data[3];
        let need = 4; // ver+rep+rsv+atyp
        if (atyp === 0x01) need += 4 + 2;
        else if (atyp === 0x03) need += 1 + data[4] + 2;
        else if (atyp === 0x04) need += 16 + 2;
        else { cleanup(); resolve(false); return; }
        if (data.length < need) { cleanup(); resolve(false); return; }
        cleanup();
        resolve(data[1] === 0x00);
      });
    }
  });
}

/** Build a SOCKS5 reply header (ATYP=domain). */
function socks5Reply(rep: number, host: string, port: number): Buffer {
  return Buffer.concat([Buffer.from([0x05, rep, 0x00]), socks5Addr(host, port)]);
}

// ── Proxy URL parsing ───────────────────────────────────────────────────────────

function parseProxyUrl(proxy: string) {
  try {
    const u = new URL(proxy);
    return {
      host: u.hostname,
      port: Number(u.port),
      username: u.username || undefined,
      password: u.password || undefined,
    };
  } catch {
    return null;
  }
}

// ── Scan cycle ──────────────────────────────────────────────────────────────────

/**
 * Full scan: fetch proxy lists from CDN, test each SOCKS5 upstream,
 * merge results into in-memory pool.
 */
async function runScan(): Promise<void> {
  try {
    const entries = await fetchProxySources();
    const socks5 = entries.filter(e => e.startsWith('socks5://'));
    if (!socks5.length) {
      console.error('[rotator] scan: nenhum proxy SOCKS5 encontrado');
      return;
    }

    console.error(`[rotator] scan: testando ${socks5.length} proxies...`);
    const limit = pLimit(CONCURRENCY);

    const results = (await Promise.allSettled(
      socks5.map(p => limit(async () => {
        const parsed = parseProxyUrl(p);
        if (!parsed) return null;
        const start = performance.now();
        const sock = new net.Socket();
        try {
          await new Promise<void>((resolve, reject) => {
            sock.connect(parsed.port, parsed.host);
            sock.on('connect', () => resolve());
            sock.on('error', reject);
            setTimeout(() => reject(new Error('timeout')), CONNECT_TIMEOUT);
          });
          const ok = await socks5Connect(sock, 'google.com', 443, CONNECT_TIMEOUT, parsed.username, parsed.password);
          sock.end();
          if (!ok) return null;
          return {
            proxy: p,
            ...parsed,
            alive: true,
            consecutiveFailures: 0,
            ping: Math.round(performance.now() - start),
          } as UpstreamProxy;
        } finally { sock.destroy(); }
      })),
    )).filter((r): r is PromiseFulfilledResult<UpstreamProxy> =>
      r.status === 'fulfilled' && r.value !== null,
    ).map(r => r.value);

    // Merge: preserve alive/dead state for proxies that persist across cycles
    const old = new Map(pool.map(p => [p.proxy, p]));
    pool = results.map(np => {
      const o = old.get(np.proxy);
      return o ? { ...np, alive: o.alive, consecutiveFailures: o.consecutiveFailures } : np;
    });

    console.error(`[rotator] scan: ${pool.length}/${socks5.length} proxies OK`);
  } catch (e) {
    console.error(`[rotator] scan error: ${(e as Error).message}`);
  }
}

// ── Health check ────────────────────────────────────────────────────────────────

const TEST_HOSTS: [string, number][] = [
  ['google.com', 443],
  ['whatsapp.com', 443],
  ['example.com', 80],
];

/** Test a single upstream against all TEST_HOSTS. Returns true if any responds. */
async function testUpstream(proxy: UpstreamProxy): Promise<boolean> {
  for (const [host, port] of TEST_HOSTS) {
    const sock = new net.Socket();
    try {
      await new Promise<void>((resolve, reject) => {
        sock.connect(proxy.port, proxy.host);
        sock.on('connect', () => resolve());
        sock.on('error', reject);
        setTimeout(() => reject(new Error('timeout')), 3_000);
      });
      const ok = await socks5Connect(sock, host, port, 3_000, proxy.username, proxy.password);
      sock.end();
      if (ok) return true;
    } catch {
      // try next host
    } finally {
      sock.destroy();
    }
  }
  return false;
}

/** Health-check all proxies in parallel. Re-activates recovered ones. */
async function healthCheck(): Promise<void> {
  const limit = pLimit(CONCURRENCY);

  await Promise.allSettled(
    pool.map(p => limit(async () => {
      const ok = await testUpstream(p);
      p.alive = ok;
      p.consecutiveFailures = ok ? 0 : p.consecutiveFailures + 1;
      if (!ok && p.consecutiveFailures >= 3) p.alive = false;
    })),
  );

  const alive = pool.filter(p => p.alive).length;
  console.error(`[rotator] health: ${alive}/${pool.length} vivos`);
}

/** Pick a random alive upstream. */
function pickAlive(): UpstreamProxy | undefined {
  const alive = pool.filter(p => p.alive);
  return alive.length ? alive[Math.floor(Math.random() * alive.length)] : undefined;
}

// ── Connection relay ────────────────────────────────────────────────────────────

/** Pipe two sockets together and track for graceful shutdown. */
function pipeSockets(a: net.Socket, b: net.Socket): void {
  activeSockets.add(a);
  activeSockets.add(b);

  const destroyPair = () => {
    activeSockets.delete(a);
    activeSockets.delete(b);
    a.destroy();
    b.destroy();
  };

  a.on('error', destroyPair);
  b.on('error', destroyPair);
  a.on('close', destroyPair);
  b.on('close', destroyPair);

  a.pipe(b);
  b.pipe(a);
}

/**
 * Relay a client connection through an upstream proxy.
 * Falls back to direct TCP if no upstream is alive.
 */
async function relayConnection(client: net.Socket, targetHost: string, targetPort: number): Promise<void> {
  // Try up to 2 upstream proxies before falling back to direct
  for (let attempt = 0; attempt < 2; attempt++) {
    const upstream = pickAlive();
    if (!upstream) break;

    const sock = new net.Socket();
    try {
      await new Promise<void>((resolve, reject) => {
        sock.connect(upstream.port, upstream.host);
        sock.on('connect', () => resolve());
        sock.on('error', reject);
        setTimeout(() => reject(new Error('timeout')), CONNECT_TIMEOUT);
      });

      const ok = await socks5Connect(sock, targetHost, targetPort, CONNECT_TIMEOUT, upstream.username, upstream.password);
      if (!ok) { sock.destroy(); continue; }

      client.write(socks5Reply(0x00, targetHost, targetPort));
      pipeSockets(client, sock);
      return;
    } catch {
      sock.destroy();
    }
  }

  // Fallback: direct connection
  console.error(`[rotator] fallback direto para ${targetHost}:${targetPort}`);
  const direct = new net.Socket();
  try {
    await new Promise<void>((resolve, reject) => {
      direct.connect(targetPort, targetHost);
      direct.on('connect', () => resolve());
      direct.on('error', reject);
      setTimeout(() => reject(new Error('timeout')), CONNECT_TIMEOUT);
    });
    client.write(socks5Reply(0x00, targetHost, targetPort));
    pipeSockets(client, direct);
  } catch {
    client.write(socks5Reply(0x04, targetHost, targetPort)); // host unreachable
    client.destroy();
  }
}

// ── SOCKS5 server ───────────────────────────────────────────────────────────────

function handleConnection(client: net.Socket): void {
  activeSockets.add(client);

  client.on('error', () => {
    activeSockets.delete(client);
    client.destroy();
  });
  client.on('close', () => {
    activeSockets.delete(client);
  });

  let buf = Buffer.alloc(0);
  let handshakeDone = false;
  let targetHost = '';
  let targetPort = 0;

  function onData(data: Buffer) {
    buf = Buffer.concat([buf, data]);

    if (!handshakeDone) {
      if (buf.length < 3) return;
      const nmethods = buf[1];
      if (buf.length < 2 + nmethods) return;
      const methods = buf.subarray(2, 2 + nmethods);
      if (!methods.includes(0x00)) {
        client.write(Buffer.from([0x05, 0xFF]));
        client.destroy();
        return;
      }
      client.write(Buffer.from([0x05, 0x00])); // accept no-auth
      handshakeDone = true;
      buf = buf.subarray(2 + nmethods);
      if (buf.length > 0) onData(Buffer.alloc(0)); // process remaining
      return;
    }

    // ── Parse CONNECT request ──
    if (buf.length < 5) return;
    const cmd = buf[1];
    const atyp = buf[3];

    if (cmd !== 0x01) {
      client.write(socks5Reply(0x07, '0.0.0.0', 0)); // command not supported
      client.destroy();
      return;
    }

    let host: string;
    if (atyp === 0x01) {
      host = Array.from(buf.subarray(4, 8)).join('.');
    } else if (atyp === 0x03) {
      const len = buf[4];
      host = buf.subarray(5, 5 + len).toString('utf8');
    } else if (atyp === 0x04) {
      const parts: string[] = [];
      for (let i = 0; i < 16; i++) parts.push(buf[4 + i].toString(16).padStart(2, '0'));
      host = `[${parts.join(':')}]`;
    } else {
      client.write(socks5Reply(0x08, '0.0.0.0', 0)); // address type not supported
      client.destroy();
      return;
    }

    let addrLen: number;
    if (atyp === 0x01) addrLen = 4;
    else if (atyp === 0x03) addrLen = 1 + buf[4];
    else addrLen = 16;

    const minLen = 4 + addrLen + 2; // ver+cmd+rsv+atyp + addr + port
    if (buf.length < minLen) return;

    targetHost = host;
    targetPort = buf.readUInt16BE(4 + addrLen);

    // Handshake complete — stop listening for SOCKS5 data, start relay
    client.removeListener('data', onData);
    relayConnection(client, targetHost, targetPort);
  }

  client.on('data', onData);
}

// ── Main ────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const server = net.createServer(handleConnection);
  server.listen(PORT);
  console.error(`[rotator] SOCKS5 server ouvindo em :${PORT}`);

  // Seed pool — async; server already accepts connections (fallback direct)
  runScan().then(() => {
    console.error(`[rotator] scan inicial: ${pool.length} proxies`);
  });

  // Periodic health-check and full scan
  setInterval(healthCheck, CHECK_INTERVAL);
  setInterval(runScan, SCAN_INTERVAL);
  console.error(`[rotator] scan a cada ${SCAN_INTERVAL / 1000}s, health a cada ${CHECK_INTERVAL / 1000}s`);

  const shutdown = () => {
    console.error('\n[rotator] desligando...');
    server.close();
    for (const sock of activeSockets) sock.destroy();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
