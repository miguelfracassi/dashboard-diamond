// Admin: GET lê | PUT {…} substitui a configuração do bot (formato do /api/bot/config)
const { sql, authAdmin, route, body, json } = require('../../api/_lib');
module.exports = route(['GET', 'PUT'], authAdmin, async (req, res) => {
  if (req.method === 'PUT') {
    const b = body(req);
    if (Array.isArray(b) || !Object.keys(b).length) return res.status(400).json({ error: 'Envie o JSON da configuração' });
    await sql`UPDATE bot_config SET data = ${json(b)}::jsonb, updated_at = NOW() WHERE id = 1`;
    return res.status(200).json({ ok: true });
  }
  const r = await sql`SELECT data, updated_at FROM bot_config WHERE id = 1`;
  res.status(200).json(r[0] || {});
});
