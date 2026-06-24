## 1. Setup e Limpeza ✅

- [x] 1.1 Remover `proxy-omniroute.ts`, `proxy-omniroute.test.ts`, `proxy-cli.ts`, `proxy-scoring.ts`
- [x] 1.2 Remover `proxy-wizard.ts`, `proxy-rotator.ts`
- [x] 1.3 Limpar `proxy-config.ts`
- [x] 1.4 Simplificar `proxy-results.ts`
- [x] 1.5 Atualizar `package.json`
- [x] 1.6 Remover `bons_proxies.json`, `isp_cache.json`, `TEST/`, `.tmp/`, `ls/`

## 2. Testes (TDD) ✅

- [x] 2.1 Teste do wizard: `validateWizardConfig()` com 5 cenários (válido, sem protocolo, maxPing fora de range, negativo, protocolo inválido)
- [x] 2.2 Teste do pool: 14 testes cobrindo add/remove/next/round-robin/skip-recent/cooldown/stats/markDead/resetFailures
- [x] 2.3 Teste do health check: markDead com 3 falhas, resetFailures
- [x] 2.4 Testes dos módulos existentes: config, source, scanner, probe (25 testes mantidos)

## 3. Implementação do Wizard ✅

- [x] 3.1 `runWizard()` com @clack/prompts (protocolos, residencial, maxPing, opencode)
- [x] 3.2 `WizardConfig` e `validateWizardConfig()` exportados

## 4. Implementação do Scan + Pool ✅

- [x] 4.1 `runScan()` com worker pool (p-limit), filtro por maxPing + residencial
- [x] 4.2 ProxyPool in-memory com add/remove/next/getAll/getAliveCount/getStats/markDead/resetFailures
- [x] 4.3 Round-robin com anti-repetição (15s cooldown por proxy)

## 5. Implementação do OpenCode Zen ✅

- [x] 5.1 `runOpenCodeZenTest()` com chamada real de modelo via fetch, retry em 429
- [x] 5.2 Integrado como etapa opcional entre scan e server start

## 6. Implementação do Server SOCKS5 ✅

- [x] 6.1 SOCKS5 handshake + CONNECT reusado do proxy-rotator
- [x] 6.2 Forwarding com round-robin via pool.next()
- [x] 6.3 Fallback direto (TCP) quando pool vazio
- [x] 6.4 Server em :1080 com seed do pool

## 7. Implementação do Runtime ✅

- [x] 7.1 `healthCheck()` com TCP connect, 3 falhas = remove
- [x] 7.2 `backgroundScan()` periódico (CDN → testa novos)
- [x] 7.3 setInterval integrado no main()

## 8. Main() e Integração Final ✅

- [x] 8.1 `main()` orquestra wizard → scan → [opencode] → server → runtime
- [x] 8.2 tsup aponta para proxy-unified.ts (build 80ms)
- [x] 8.3 `pnpm build` compila (26KB) + 44 testes passam
