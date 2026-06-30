/**
 * proxy-logger.ts — Dashboard TUI para o servidor SOCKS5.
 *
 * Layout:
 *   [0] Barra de status (bold blue bg)
 *   [1] Cabeçalho das colunas
 *   [2..N] Conexões recentes (mais recente embaixo)
 *   [N+1] Linha de evento (dim)
 *
 * Zero dependências — ANSI escape codes + readline.
 * Só ativa em TTY real.
 */

import * as readline from 'node:readline';

// ── Tipos ──

export interface ConnLogEntry {
  connId: number;
  target: string;
  proxy: string | null; // null = fallback direto
  /** Short CDN/list tag (e.g. 'proxifly', 'proxyscrape-v4'). Shown in the TUI. */
  source?: string;
  ok: boolean;
  isDirect: boolean;
  ms: number;
  error?: string;
}

// ── Dashboard ──

export class Dashboard {
  private startedAt = Date.now();
  private entries: ConnLogEntry[] = [];
  private maxRows_: number;
  private alive = 0;
  private total = 0;
  private eventMsg = '';
  private connCount = 0;
  private okCount = 0;
  private bytesMap = new Map<number, { up: number; down: number }>();
  #enabled = false;

  get enabled(): boolean {
    return this.#enabled;
  }

  constructor() {
    this.maxRows_ = Math.max(3, ((process.stdout.rows || 24) - 4));
    if (process.stdout.isTTY) {
      process.stdout.on('resize', () => {
        this.maxRows_ = Math.max(3, ((process.stdout.rows || 24) - 4));
        if (this.#enabled) this.redraw();
      });
    }
  }

  enable(): void {
    if (!process.stdout.isTTY || this.#enabled) return;
    this.#enabled = true;
    console.clear();
    this.redraw();
  }

  disable(): void {
    if (!this.#enabled) return;
    this.#enabled = false;
    // Move cursor abaixo da área do TUI e limpa
    const lastRow = (process.stdout.rows || 24);
    readline.cursorTo(process.stdout, 0, lastRow);
    readline.clearScreenDown(process.stdout);
    process.stdout.write('\x1b[0m');
  }

  destroy(): void {
    this.disable();
    const duration = this.formatUptime((Date.now() - this.startedAt) / 1000);
    const rate = this.connCount > 0 ? Math.round((this.okCount / this.connCount) * 100) : 100;
    console.log(`📊 ${this.connCount} conexões · ${this.okCount} OK (${rate}%) · ⏱ ${duration}`);
  }

  setStats(aliveProxies: number, totalProxies: number): void {
    this.alive = aliveProxies;
    this.total = totalProxies;
    if (this.#enabled) this.drawBar();
  }

  push(entry: ConnLogEntry): void {
    if (!this.#enabled) return;
    this.connCount++;
    if (entry.ok) this.okCount++;
    this.entries.push(entry);

    // Limpa entradas velhas para não acumular
    if (this.entries.length > this.maxRows_ + 200) {
      const n = this.entries.length - this.maxRows_;
      for (let i = 0; i < n; i++) this.bytesMap.delete(this.entries[i].connId);
      this.entries.splice(0, n);
    }

    this.drawEntry(this.entries.length - 1);
    this.drawBar();
  }

  setConnBytes(connId: number, up: number, down: number): void {
    this.bytesMap.set(connId, { up, down });
    const idx = this.entries.findIndex(e => e.connId === connId);
    if (idx >= 0) this.drawEntry(idx);
  }

  event(msg: string): void {
    this.eventMsg = msg;
    if (this.#enabled) this.drawEvent();
  }

  redraw(): void {
    if (!this.#enabled) return;
    this.drawBar();
    this.drawHeaders();
    this.clearContent();
    for (let i = 0; i < this.entries.length; i++) this.drawEntry(i);
    this.drawEvent();
  }

  // ── Desenho ──

  private drawBar(): void {
    const uptime = this.formatUptime((Date.now() - this.startedAt) / 1000);
    const rate = this.connCount > 0 ? Math.round((this.okCount / this.connCount) * 100) : 100;
    const text = `🔗 ${this.alive}/${this.total}  ✅ ${rate}% (${this.okCount}/${this.connCount})  ⏱ ${uptime}`;
    readline.cursorTo(process.stdout, 0, 0);
    // blue bg, white bold
    process.stdout.write(`\x1b[44;97m${text.padEnd(process.stdout.columns - 1)}\x1b[0m`);
  }

  private drawHeaders(): void {
    readline.cursorTo(process.stdout, 0, 1);
    const h = '  #  Destino              Provider     Proxy                    Status      Tempo    Bytes';
    process.stdout.write(`\x1b[2m${h.substring(0, process.stdout.columns - 1)}\x1b[0m`);
  }

  private visibleWindow(): { start: number; count: number } {
    if (this.entries.length <= this.maxRows_) return { start: 0, count: this.entries.length };
    return { start: this.entries.length - this.maxRows_, count: this.maxRows_ };
  }

  private entryRow(idx: number): string {
    const e = this.entries[idx];
    const dest = trunc(e.target, 22);
    const provider = e.isDirect ? 'direct' : trunc(e.source ?? '?', 12);
    const proxy = e.proxy ? trunc(e.proxy, 22) : 'DIRECT'.padEnd(22);
    const status = e.ok
      ? (e.isDirect ? 'OK DIR ' : 'OK PRX ')
      : (e.isDirect ? 'FAIL DIR' : 'FAIL PRX');
    const time = e.ok
      ? `${e.ms}ms`.padStart(8)
      : trunc(e.error || 'TIMEOUT', 8).padStart(8);
    const b = this.bytesMap.get(e.connId);
    const bytes = b ? this.formatBytes(b.down).padStart(8) : ' '.repeat(8);
    return ` ${String(e.connId).padStart(3)} ${dest} ${provider.padEnd(12)} ${proxy} ${status} ${time} ${bytes}`;
  }

  private rowOf(idx: number): number | null {
    const w = this.visibleWindow();
    if (idx < w.start || idx >= w.start + w.count) return null;
    return 2 + (idx - w.start);
  }

  private drawEntry(idx: number): void {
    const row = this.rowOf(idx);
    if (row === null) return;
    readline.cursorTo(process.stdout, 0, row);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(this.entryRow(idx));
  }

  private clearContent(): void {
    for (let r = 2; r < 2 + this.maxRows_; r++) {
      readline.cursorTo(process.stdout, 0, r);
      readline.clearLine(process.stdout, 0);
    }
  }

  private drawEvent(): void {
    const row = (process.stdout.rows || 24) - 1;
    readline.cursorTo(process.stdout, 0, row);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(`\x1b[2m${this.eventMsg.substring(0, process.stdout.columns - 1)}\x1b[0m`);
  }

  // ── Helpers de formatação ──

  private formatBytes(n: number): string {
    if (!n) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
    return `${(n / 1024 ** i).toFixed(1)}${u[i]}`;
  }

  private formatUptime(s: number): string {
    if (s < 60) return `${s.toFixed(0)}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m${(s % 60).toFixed(0)}s`;
    return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  }
}

function trunc(s: string, max: number): string {
  if (s.length <= max) return s.padEnd(max);
  return s.substring(0, max - 2) + '…';
}

// Singleton exportado — compartilhado pelo proxy-unified.ts
export const dashboard = new Dashboard();
