# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Build (compile TypeScript to dist/)
npm run build

# Run all tests (including OmniRoute tests)
npm test

# Run a single test file directly
tsx --test proxy-utils.test.ts
tsx --test proxy-omniroute.test.ts

# Run proxy scanner (unified — wizard if no flags, headless if flags provided)
npm run check_proxy

# Run residential-only scanner (backward-compat alias for --residential-only)
npm run check_proxy_residencial

# Test mode — fetches CDN, samples 30 proxies, must return ≥3
node ./dist/check_proxy.js --test

# Test mode with debug logging
node ./dist/check_proxy.js --test --debug

# Headless mode with filters (skips wizard)
node ./dist/check_proxy.js --protocols http,socks5 --min-score 50
node ./dist/check_proxy.js --protocols socks5 --min-score 70 --residential-only

# Debug flag (verbose per-step logging, available in any mode)
node ./dist/check_proxy.js --protocols http --debug
node ./dist/check_proxy.js --test --debug

# OmniRoute import/export
node ./dist/check_proxy.js --omniroute-import meu_arquivo.txt --min-score 30
node ./dist/check_proxy.js --omniroute  # export results also as OmniRoute .txt
node ./dist/check_proxy.js --omniroute-import proxies.txt --omniroute

# Important: always build before running scanners from dist/
# Build is a single 80ms step — always rebuild, no excuses
```

## Architecture

The project is a TypeScript proxy checker that scrapes free proxy lists, tests their latency and speed, classifies them (residential vs datacenter), and persists scored results to JSON files.

### Entry Points

- **`check_proxy.ts`** — Único entry point. Suporta wizard interativo (sem flags, via `@clack/prompts`) ou modo CLI headless (com `--protocols`, `--min-score`, `--residential-only`, `--omniroute`, `--omniroute-import`, `--test`). Aceita HTTP, HTTPS, SOCKS4, SOCKS5. Output: `bons_proxies.json` (ou `TEST/bons_proxies_residenciais.json` com `--residential-only`). OmniRoute export opcional via `--omniroute`.
- **`check_proxy_residencial.ts`** — Removido. Substituído por `check_proxy.ts --residential-only`.

### Module Layers (all single-file, no nesting)

| Module | Responsibility |
|---|---|
| `proxy-config.ts` | Constants: proxy source CDN URLs, speed test URL builder, sample sizes, protocol types |
| `proxy-cli.ts` | CLI argument parser via `process.argv` (zero deps) |
| `proxy-wizard.ts` | Interactive wizard usando `@clack/prompts` (multiselect, text, confirm) |
| `proxy-source.ts` | Raw proxy list parsing: normalizes schemes, skips comments, deduplicates |
| `proxy-probe.ts` | Network probing: `measureProxyLatency()` does HEAD requests, `measureAdaptiveSpeed()` downloads from Cloudflare speed test |
| `proxy-metrics.ts` | Pure calculations: `calculateMedian`, `calculateP95`, `calculateSuccessRate`, `calculateThroughputMbps` |
| `proxy-scoring.ts` | Performance scoring: normalizes ping (0-3000ms) and speed (0-10 Mbps) into a 0-100 weighted score (70% ping, 30% speed) |
| `proxy-results.ts` | Types (`ProxyResult`, `ScoredProxyResult`), ranking, and merge logic (keeps best result per proxy URL) |
| `proxy-storage.ts` | Atomic JSON persistence: reads existing results, merges new ones, writes via temp-file-then-rename |
| `proxy-omniroute.ts` | OmniRoute bulk format: `parseOmniRouteBulk()` for import, `formatAsOmniRouteBulk()` for export |
| `proxy-fixtures.ts` | Test fixtures for all modules |

### Data Flow

1. **Fetch** — Download raw proxy lists from CDN source URLs in `proxy-config.ts`
2. **Parse** — `normalizeProxySourceEntries()` normalizes and deduplicates entries
3. **Probe** — Concurrently (p-limit, default 50 concurrency):
   - Latency: 3x HEAD requests to target URL via proxy agent
   - ISP/Geo: ip-api.com lookup to classify residential vs cloud
   - Speed: adaptive download from Cloudflare (250KB then 1MB if first succeeds)
4. **Score** — `scoreProxyResult()` normalizes ping + Mbps into a 0-100 score
5. **Persist** — `persistProxyResults()` merges with existing results file atomically, ranked by score

## Engineering Philosophy

### Modernidade com vantagem real — nunca por hype

Cada atualização de tecnologia ou dependência neste projeto precisa responder SIM a uma pergunta:

> **"Isso traz uma vantagem concreta e mensurável?"**

Exemplos de vantagens que justificam uma atualização:
- **Build 60-100x mais rápido** (tsc → tsup com esbuild em Go)
- **Uma dependência a menos** (node-fetch removido porque Node 24 tem fetch nativo)
- **Zero custo de migração** com ganho imediato (ts-node → tsx)
- **Melhor segurança** (versão com CVE conhecido → versão corrigida)
- **Compatibilidade futura** (depreciação anunciada upstream)

Exemplos que NÃO justificam:
- Apenas subir minor version "pra ficar atualizado"
- Biblioteca X porque "todo mundo usa" sem resolver um problema real
- Framework Y versão N+1 sem mudança que impacte o projeto

### Como decidimos

1. **Identificar a dor atual** — O que está lento, pesado, inseguro ou quebrado?
2. **Pesquisar alternativa** — A nova tecnologia resolve essa dor? Com que custo de migração?
3. **Mensurar o ganho** — Antes/depois numérico (ms, KB, número de dependências)
4. **Executar só se o saldo for positivo** — Ganho concreto > custo de migração

### Exemplo concreto (aplicado neste projeto)

| Decisão | Dor | Solução | Ganho mensurável |
|---|---|---|---|
| tsc → tsup | Build lento (~5-8s) | esbuild em Go | Build em **80ms** (60-100x mais rápido) |
| ts-node → tsx | Loader pesado e lento | esbuild como loader | Testes mais rápidos, -1 dependência |
| node-fetch → fetch nativo | Dependência desnecessária | Node 24 já tem nativo | -1 dependência na node_modules |
| moduleResolution "bundler" | Config legada | Alinhado com tooling real | TypeScript entende bundlers |
| verbatimModuleSyntax | Import sem tipo explícito | Best practice TS moderno | Código mais explícito e seguro |

### Key Design Decisions

- Uses `node:test` (built-in, no Jest/Vitest) with `node:assert/strict`
- Uses `tsx` for running tests directly (esbuild-powered, replaces ts-node)
- Uses `tsup` (esbuild) for production builds — **80ms build time**
- Scanners must be built first (`pnpm build`), then run from `dist/`
- Native `fetch` (Node 24+) — no node-fetch dependency
- `p-limit` controls concurrency (50 by default, 1 in test mode)
- Supports HTTP, HTTPS, SOCKS4, and SOCKS5 proxies
- Wizard interativo com `@clack/prompts` (multiselect, text, confirm) — moderno, polido, sem TUI bugado
- OmniRoute bulk import/export: pipe-delimited format `NAME|HOST|PORT|USERNAME|PASSWORD|TYPE|REGION|STATUS|NOTES`
