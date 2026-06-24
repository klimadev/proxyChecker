# proxy-unified

## Input

Wizard interativo com @clack/prompts:
- Protocolos aceitos (multiselect: http, https, socks4, socks5)
- Só residenciais? (confirm)
- Ping máximo em ms (text, default 3000)
- Testar com OpenCode Zen? (confirm)

## Behavior

1. **Setup phase** — wizard → scan CDN → probe → filtra por ping/residencial → [opencode] → pool
2. **Runtime phase** — server SOCKS5 :1080 → health check (30s, só TCP) → full scan (10min, sem opencode)

## Output

- Server SOCKS5 rodando em :1080
- Pool in-memory atualizado continuamente
- Logs no stderr: progresso do scan, health check, rotação

## Edge Cases

- Pool vazio → fallback direto (sem proxy)
- Todas as proxies morrem → health check esvazia pool, background scan tenta repopular
- Erro no scan inicial → avisa e tenta de novo em 30s
- Conexão cai durante forwarding → fecha par de sockets, libera proxy pro próximo cliente

## Non-Requirements

- Sem persistência
- Sem CLI flags
- Sem OmniRoute
- Sem autenticação SOCKS5
- Sem upstream HTTP/HTTPS (só SOCKS5)
