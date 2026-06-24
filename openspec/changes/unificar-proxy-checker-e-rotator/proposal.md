# Unificar Proxy Checker e Rotator

## Why

O projeto tem dois entry points que duplicam lógica de scan (`check_proxy.ts` e `proxy-rotator.ts`)
sem reúso entre si. O wizard do checker faz um scan one-shot e morre; o rotator faz scan próprio
(só TCP, sem ISP/speed) e mantém server SOCKS5 em loop. Não há fluxo que una os dois:
configurar um pool curado com o wizard e depois mantê-lo rodando como servidor rotativo.

## What Changes

- **Unificar** `check_proxy.ts` + `proxy-rotator.ts` em um único entry point com wizard interativo
- **Adicionar** wizard inicial que pergunta protocolos, residencial-only, max ping e OpenCode Zen
- **Adicionar** scan one-shot com full probe (reusando proxy-scanner.ts) para seed do pool
- **Adicionar** server SOCKS5 com rotação round-robin após scan inicial
- **Adicionar** health check periódico (conectividade, sem modelo) — 3 falhas = remove do pool
- **Adicionar** full scan periódico em background para descobrir proxies novas
- **Adicionar** OpenCode Zen test como one-time na inicialização (chamada real de modelo)
- **Remover** `proxy-omniroute.ts` e dependências (OmniRoute export/import) — **BREAKING**
- **Remover** `proxy-cli.ts` e `proxy-wizard.ts` — absorvidos pelo entry único
- **Remover** `proxy-scoring.ts` — score substituído por max ping direto
- **Remover** persistência em JSON (`bons_proxies.json`, `isp_cache.json`) — **BREAKING**
- **Remover** CLI flags — só wizard interativo via `@clack/prompts`
- **Simplificar** `proxy-results.ts` — remover merge/score/rank que não serão mais usados

## Capabilities

### New Capabilities

- **proxy-check-wizard** — Wizard interativo para configurar scan e iniciar rotator
- **proxy-rotator-server** — Server SOCKS5 com pool em memória e rotação round-robin
- **proxy-health-check** — Verificação periódica de conectividade dos proxies no pool
- **proxy-opencode-zen** — Teste one-time com modelo real via OpenCode Zen API

### Modified Capabilities

Nenhuma — specs existentes não cobrem entrada/saída do sistema.

## Impact

- Arquivos removidos: `check_proxy.ts`, `proxy-rotator.ts`, `proxy-cli.ts`, `proxy-wizard.ts`,
  `proxy-omniroute.ts`, `proxy-omniroute.test.ts`, `proxy-scoring.ts`
- Arquivos modificados: `proxy-results.ts` (simplificar), `proxy-config.ts` (limpar),
  `proxy-rotator.ts` (refatorar para exportar módulo)
- `package.json`: scripts atualizados (`check_proxy` → entry único, remover `start:rotator`)
- Dependências removidas: `proxy-omniroute.ts` (e suas dependências transitivas)
- Quebra de compatibilidade: sem CLI flags, sem persistência JSON, sem OmniRoute
