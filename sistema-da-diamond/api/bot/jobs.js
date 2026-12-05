// GET /api/bot/jobs -> fila de ações pendentes pedidas no painel
const { sql, authBot, route } = require('../_lib');
module.exports = route(['GET'], authBot, async (req, res) => {
  const r = await sql`SELECT id, type, channel_id, payload FROM jobs WHERE status = 'pending' ORDER BY id LIMIT 20`;
  res.status(200).json(r.map((j) => ({ id: String(j.id), type: j.type, channel_id: j.channel_id, payload: j.payload })));
});
