// POST /api/bot/heartbeat -> status do bot (alimenta /visao-geral)
const { sql, authBot, route, body, json } = require('../_lib');
module.exports = route(['POST'], authBot, async (req, res) => {
  await sql`INSERT INTO heartbeat (id, data, updated_at) VALUES (1, ${json(body(req))}::jsonb, NOW())
            ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`;
  res.status(200).json({ ok: true });
});
