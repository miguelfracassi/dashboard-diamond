// POST /api/events {"type","ts","data"} -> atividade recente e estatísticas
const { sql, authBot, route, body, str, json } = require('./_lib');
module.exports = route(['POST'], authBot, async (req, res) => {
  const b = body(req);
  const type = str(b.type, 60);
  if (!type) return res.status(400).json({ error: 'type é obrigatório' });
  const d = new Date(b.ts);
  const ts = isNaN(d.getTime()) ? new Date() : d;
  await sql`INSERT INTO events (type, ts, data) VALUES (${type}, ${ts.toISOString()}::timestamptz, ${json(b.data)}::jsonb)`;
  res.status(200).json({ ok: true });
});
