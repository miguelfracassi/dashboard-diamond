# Diamond Sistema

Painel (index.html) + backend do bot na Vercel (funções em `api/`) com banco Neon.

## Estrutura
- `index.html`: dashboard (visão geral já ligada ao bot)
- `api/`: funções serverless da Vercel (as rotas `/api/admin/*` ficam em `api/admin.js`, que chama os arquivos de `lib/admin/`; assim o projeto usa 10 funções e cabe no plano Hobby, limite de 12)
- `bot/main.py`: o bot do Discord (rode no seu PC/servidor com `python main.py`)
- `schema.sql`: tabelas do banco (rode no SQL Editor do Neon)
- `config-inicial.json`: configuração inicial do bot (grave com PUT /api/admin/config)

## Variáveis de ambiente (Vercel > Settings > Environment Variables)
`DATABASE_URL`, `ADMIN_SECRET`, `GROQ_API_KEY` (veja `.env.example`).
Depois de criar ou mudar uma variável, faça um novo deploy.

## Passo a passo
1. Neon: rode o `schema.sql`.
2. Vercel: suba o projeto e configure as variáveis.
3. Grave a config:
   `curl -X PUT https://SEU-SITE/api/admin/config -H "Authorization: Bearer SEU_ADMIN_SECRET" -H "Content-Type: application/json" --data @config-inicial.json`
4. Crie a chave do bot:
   `curl -X POST https://SEU-SITE/api/admin/keys -H "Authorization: Bearer SEU_ADMIN_SECRET" -H "Content-Type: application/json" -d "{\"name\":\"Bot\"}"`
   (a `sk_live_...` aparece uma única vez)
5. Em `bot/main.py`, preencha `TOKEN` e `API_KEY`, ative o "Server Members Intent" no Developer Portal e rode:
   `pip install -U discord.py aiohttp` e `python main.py`

## Rotas do bot (Authorization: Bearer <chave sk_live_...>)
`/api/bot/config`, `/api/bot/jobs`, `/api/bot/jobs/{id}/ack`, `/api/bot/heartbeat`,
`/api/events`, `/api/tickets`, `/api/tickets/{id}`, `/api/sales`, `/api/cord-ia`

## Rotas de administração (Authorization: Bearer <ADMIN_SECRET> ou token de sessão)
`/api/admin/login` (POST {password} -> token de 30 dias), `/api/admin/status` (status do bot),
`/api/admin/keys` (criar/listar/revogar chaves), `/api/admin/config` (ler/gravar a config do bot),
`/api/admin/jobs` (criar/listar jobs; send_panel exige payload {"which":"attendance"|"shop"}).
