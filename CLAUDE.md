# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Build (compile TypeScript to dist/)
pnpm build

# Run all tests
pnpm test

# Run proxy-unified tests (pool, wizard, health check)
pnpm tsx --test proxy-unified.test.ts

# Run utility module tests (config, source parser, scanner, probe)
pnpm tsx --test proxy-utils.test.ts

# Build + start unified proxy (wizard interativo → scan → SOCKS5 server :1080)
pnpm start

# Start directly (without build)
pnpm tsx proxy-unified.ts

# Auto mode (no wizard) — socks5 + OpenCode Zen, exits in ~90s
# Use this to test the real flow without interactive prompts
pnpm tsx proxy-unified.ts --auto
```

## Environment Variables

| Var | Default | Description |
|---|---|---|
| `PORT` | `1080` | SOCKS5 server listen port |
| `CHECK_INTERVAL` | `30000` | Health check interval in ms |
| `SCAN_INTERVAL` | `600000` | Full background scan interval in ms |
| `PROXY_USER` | `opencode` | SOCKS5 server username (RFC 1929). Default `opencode`. Override via env var. |
| `PROXY_PASS` | `zen2026` | SOCKS5 server password (RFC 1929). Default `zen2026`. Override via env var. Auth sempre ativa (default ou custom). |

## Architecture

The project is a **unified proxy checker + rotator**:

1. **Wizard** (`@clack/prompts`) pergunta protocolos, residencial-only, OpenCode Zen
2. **Scan** baixa listas CDN (6 fontes, paralelo), testa proxies **em lotes de 500 simultaneamente** (timeout 6s), resultados com motivo explícito de passa/descarta
3. **OpenCode Zen test** opcional — chama modelo real (chat completions) em paralelo, descarta com motivo explícito
4. **SOCKS5 server** em `:1080` com pool em memória, round-robin, anti-repetição
5. **Health check** periódico (só TCP, sem modelo) — remove após 3 falhas
6. **Background scan** periódico — descobre proxies novas, re-testa mortas

## Module Layers

| Module | Responsibility |
|---|---|
| `proxy-unified.ts` | Entry point: wizard, pool, scan orchestration, OpenCode Zen, SOCKS5 server, health check, background scan, main() |
| `proxy-config.ts` | Constants: proxy source CDN URLs, protocol types, cloud providers, OpenCode Zen config |
| `proxy-source.ts` | Raw proxy list parsing: normalizes schemes, skips comments, deduplicates |
| `proxy-probe.ts` | Network probing: `probeViaIpApi()` faz GET único para ip-api via proxy |
| `proxy-scanner.ts` | CDN fetching, `testProxy()` com probe completo, `checkISP()` com cache em memória, `classifyCloud()`, `createConnector()` |
| `proxy-results.ts` | Types only (`ProxyResult`, `ScoredProxyResult`) |
| `proxy-fixtures.ts` | Test fixtures |
| `proxy-unified.test.ts` | Tests for pool, wizard validation |
| `proxy-utils.test.ts` | Tests for config, source, scanner, probe modules |

## Data Flow

```
User → Wizard (@clack/prompts)
         ├── protocolos (http/https/socks4/socks5)
         ├── só residenciais?
         └── testar OpenCode Zen?

     → Scan (batches de 500, Promise.all simultâneo)
         ├── CDN lists (fetchProxySources, 6 sources em paralelo)
         ├── Lotes de 500 com timeout 6s
         ├── probe via ip-api (latency + ISP)
         ├── filtro residencial
         └── Resultado individual com motivo explícito 🟢/🔴

     → [OpenCode Zen] (cíclico, substitui scan timer)
         └── Testa cada proxy com chat completions real em paralelo
         └── Descarta com motivo explícito

     → SOCKS5 server :1080
         ├── Pool em memória (sorted by ping)
         ├── Round-robin with anti-repetição (15s cooldown)
         ├── Health check (30s, só TCP)
         └── Background scan (10min, conectividade + ISP)

     → Processo vive até SIGINT/SIGTERM
         └── Fallback direto se pool vazio
```

## Key Design Decisions

- Uses `node:test` (built-in, no Jest/Vitest) with `node:assert/strict`
- Uses `tsx` for running tests directly (esbuild-powered, replaces ts-node)
- Uses `tsup` (esbuild) for production builds — **~80ms build time**
- Native `fetch` (Node 24+) — no `node-fetch` dependency
- `p-limit` controls concurrency
- Supports HTTP, HTTPS, SOCKS4, and SOCKS5 proxies (upstream)
- SOCKS5 server (inbound) only — translates to upstream SOCKS5
- SOCKS5 inbound sempre exige user/pass (RFC 1929). Default `opencode`/`zen2026`, override via `PROXY_USER`/`PROXY_PASS`.
- OpenCode Zen test é cíclico (contínuo), rescan on-demand quando pool degrada
- Pool 100% in-memory, sem persistência JSON
- Score baseado em ping + penalidade por falhas consecutivas para ranking
- `--auto` flag pula o wizard (socks5 + OpenCode Zen, timeout 90s) — pra IA testar
- Health check usa TCP connect (nunca modelo) — quebra o loop infinito
