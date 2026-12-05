# Diamond Sistema

Painel (design) + backend do bot na Vercel (funções em `api/`) com banco Neon.

## Variáveis de ambiente (Vercel > Settings > Environment Variables)
`DATABASE_URL`, `ADMIN_SECRET`, `GROQ_API_KEY` (veja `.env.example`).

## Rotas do bot (Authorization: Bearer <chave>)
`/api/bot/config`, `/api/bot/jobs`, `/api/bot/jobs/{id}/ack`, `/api/bot/heartbeat`,
`/api/events`, `/api/tickets`, `/api/tickets/{id}`, `/api/sales`, `/api/cord-ia`

## Rotas de administração (Authorization: Bearer <ADMIN_SECRET>)
`/api/admin/keys` (criar/listar/revogar chaves), `/api/admin/config` (ler/gravar a config do bot),
`/api/admin/jobs` (criar/listar jobs, ex.: enviar painel).
