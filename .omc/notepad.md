# Notepad
<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->

## Priority Context
<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->

## Working Memory
<!-- Session notes. Auto-pruned after 7 days. -->
### 2026-06-23 11:14
Decisões de design para unificação proxy checker + rotator:
- OpenCode Zen: one-time na inicialização, não no health check (quebra loop infinito)
- Rotator: upstream só SOCKS5 por enquanto (forwarding via SOCKS5 handshake)
- OmniRoute: removido (deprecated)
- Interface: só wizard interativo com @clack/prompts, sem CLI flags
- Score substituído por max ping direto (ms)
- Sem persistência em JSON, full in-memory
- TDD: testes primeiro
- Remover: check_proxy.ts, proxy-rotator.ts (refatorado), proxy-omniroute.ts, proxy-cli.ts, proxy-wizard.ts (absorvido), bons_proxies.json, isp_cache.json, TEST/, .tmp/


## MANUAL
<!-- User content. Never auto-pruned. -->

