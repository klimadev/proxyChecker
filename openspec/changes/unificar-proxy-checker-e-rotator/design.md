## Context

O projeto hoje tem dois entry points que não conversam entre si:

- **`check_proxy.ts`** — wizard interativo → scan CDN → probe (latency+ISP) → score → persist JSON. Morre ao terminar.
- **`proxy-rotator.ts`** — scan só TCP → pool SOCKS5 in-memory → server SOCKS5 em :1080 com health check e full scan periódico.

Ambos puxam CDN, ambos testam conectividade, mas cada um implementa do seu jeito. Não há como
"curar" um pool com o wizard completo e depois mantê-lo rodando como servidor rotativo.

A unificação propõe um único entry point: wizard interativo → scan completo → seed do pool →
server SOCKS5 rodando com health check + background scan.

## Goals / Non-Goals

**Goals:**
- Unificar os dois entry points em um único fluxo (wizard → setup → runtime)
- Remover OmniRoute, CLI flags, persistência JSON
- Substituir score por max ping (ms)
- OpenCode Zen test one-time na inicialização
- Server SOCKS5 em :1080 com round-robin, evitando repetir proxy
- Health check periódico sem chamada de modelo (quebra loop infinito)
- Full scan periódico em background para descobrir proxies novas
- TDD: testes primeiro, depois implementação

**Non-Goals:**
- Suporte a upstream HTTP/HTTPS no rotator (só SOCKS5)
- Autenticação no server SOCKS5
- Persistência de qualquer tipo
- CLI flags (só wizard)
- OmniRoute export/import
- Score composto (ping/speed) — só ping

## Decisions

### 1. Entry point único: `proxy-unified.ts`

`check_proxy.ts` e `proxy-rotator.ts` são fundidos em `proxy-unified.ts`.
Estrutura do arquivo:

```
proxy-unified.ts
├── runWizard()        — @clack/prompts: protocolos, residencial, maxPing, opencode
├── runScan()          — Worker pool full probe via proxy-scanner.ts
├── testOpenCodeZen()  — One-time, chama modelo real, filtra pool
├── startServer()      — SOCKS5 :1080, aceita conexões, round-robin
├── healthCheck()      — TCP connect, 3 fails = remove
├── backgroundScan()   — periódico: CDN → testa novos, re-testa mortos
└── main()             — orquestra fases
```

### 2. Wizard simplificado (@clack/prompts)

| Passo | Tipo | Default |
|---|---|---|
| Protocolos | multiselect | http, https, socks4, socks5 |
| Só residenciais? | confirm | false |
| Ping máximo (ms) | text | 3000 |
| Testar com OpenCode Zen? | confirm | false |

Sem score, sem OmniRoute, sem CLI flags.

### 3. OpenCode Zen: one-time

- Só roda durante o setup (fase 1), nunca no health check ou background scan
- Usa `proxy-config.ts` (já tem `OPENCODE_ZEN` com apiKey, baseUrl, model)
- Filtra o pool: só proxies que respondem ao modelo são mantidas
- Quebra o loop infinito: health check testa SÓ conectividade TCP

### 4. Health check: só TCP, nunca modelo

- Conecta no proxy, verifica se responde handshake SOCKS5
- 3 falhas consecutivas → marca como `dead` e remove do pool
- Intervalo: 30s (configurável via env `CHECK_INTERVAL`)
- NUNCA chama OpenCode Zen (custo API + loop infinito)

### 5. Full scan periódico: conectividade, ISP lookup

- A cada 10min (configurável via env `SCAN_INTERVAL`)
- Puxa listas CDN, testa proxies novas com probe completo (latency + ISP)
- Re-testa proxies mortas
- Adiciona ao pool se passarem
- SEM OpenCode Zen, SEM speed test
- Usa `proxy-scanner.ts` (testProxy) com paralelismo alto

### 6. Round-robin com anti-repetição

- Pool é um array ordenado por ping crescente
- Índice round-robin avança a cada conexão
- Timestamp de último uso por proxy: se foi usado há < N segundos, pula
- Fallback: se todos foram usados recentemente, usa o mais antigo
- Evita repetir mesmo proxy em curto intervalo

### 7. Pool in-memory: sem persistência

- Pool vive na memória do processo
- Scan inicial seeda o pool
- Health check e background scan atualizam o pool em tempo real
- Sem `bons_proxies.json`, sem `isp_cache.json`

### 8. Arquivos removidos

| Arquivo | Motivo |
|---|---|
| `check_proxy.ts` | Substituído por `proxy-unified.ts` |
| `proxy-rotator.ts` | Refatorado — lógica de SOCKS5 + scan incorporada |
| `proxy-cli.ts` | Só wizard, sem flags |
| `proxy-wizard.ts` | Absorvido no unified |
| `proxy-omniroute.ts` | Removido (deprecated) |
| `proxy-omniroute.test.ts` | Removido |
| `proxy-scoring.ts` | Score substituído por max ping |
| `bons_proxies.json` | Sem persistência |
| `isp_cache.json` | Sem persistência |

### 9. Arquivos mantidos

| Arquivo | Uso |
|---|---|
| `proxy-config.ts` | Constantes (PROTOCOLS, CDN URLs, OPENCODE_ZEN) |
| `proxy-source.ts` | Parsing de listas (normalizeProxySourceEntries) |
| `proxy-probe.ts` | Probe via ip-api (probeViaIpApi) |
| `proxy-results.ts` | Tipos (ProxyResult, ScoredProxyResult) |
| `proxy-scanner.ts` | testProxy, fetchProxySources, checkISP (usado no scan) |
| `proxy-fixtures.ts` | Test fixtures |
| `proxy-utils.test.ts` | Testes existentes |
| `package.json` | Scripts atualizados |

### 10. SOCKS5 server: reuso do proxy-rotator atual

A implementação SOCKS5 atual do `proxy-rotator.ts` faz:
- Handshake SOCKS5 com autenticação opcional (RFC 1929)
- Forwarding TCP via upstream proxy
- Fallback direto quando pool vazio

A lógica de handshake/forwarding é reusada. O que muda:
- Pool inicial vem do scan completo (não do scan só-TCP do rotator)
- O main loop do server é integrado no unified
- Remover autenticação (sempre sem senha)

## Risks / Trade-offs

- **[Risco] OpenCode Zen pode deixar setup muito lento** → Mostrar progresso no terminal. Se tiver 100 proxies e cada modelo demora 2s, são ~200s. Aceitável pra one-time.
- **[Risco] Proxy morre entre health checks** → Health check a cada 30s. Se uma proxy morre, no máximo 30s de falhas. Aceitável.
- **[Risco] Pool fica vazio** → Fallback direto (TCP sem proxy). Log avisando. O background scan vai tentar repopular.
- **[Risco] Perda de boas proxies entre restart** → Sem persistência, o pool sempre começa vazio. Aceitável — o scan inicial é rápido o suficiente.
- **[Risco] Nova proxy descoberta no background não é testada com modelo** → Aceito. OpenCode é one-time. Se o usuário quer proxies 100% verificadas, reinicia o processo.
