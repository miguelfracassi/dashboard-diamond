// POST /api/bot/jobs/{id}/ack  {"status":"done"} ou {"status":"error","error":"..."}
const { sql, authBot, route, body, str } = require('../../../_lib');
module.exports = route(['POST'], authBot, async (req, res) => {
  const id = String(req.query.id || '');
  if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'ID inválido' });
  const b = body(req);
  const status = b.status === 'error' ? 'error' : 'done';
  await sql`UPDATE jobs SET status = ${status}, error = ${str(b.error, 300)}, done_at = NOW() WHERE id = ${id}`;
  res.status(200).json({ ok: true });
});
