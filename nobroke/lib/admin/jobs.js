// Admin: POST {"type","channel_id","payload"} cria um job para o bot | GET lista os últimos
const { sql, authAdmin, route, body, str, json } = require('../../api/_lib');
const TYPES = ['send_panel', 'send_welcome_test', 'send_message', 'ai_post'];
module.exports = route(['GET', 'POST'], authAdmin, async (req, res) => {
  if (req.method === 'POST') {
    const b = body(req);
    if (!TYPES.includes(b.type)) return res.status(400).json({ error: 'type deve ser: ' + TYPES.join(', ') });
    const r = await sql`INSERT INTO jobs (type, channel_id, payload) VALUES (${b.type}, ${str(b.channel_id, 30)}, ${json(b.payload)}::jsonb) RETURNING id`;
    return res.status(200).json({ id: String(r[0].id) });
  }
  const r = await sql`SELECT id, type, channel_id, status, error, created_at, done_at FROM jobs ORDER BY id DESC LIMIT 30`;
  res.status(200).json(r);
});
