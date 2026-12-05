// PATCH /api/tickets/{id} {"status":"open|claimed|closed","claimed_by":{"id","tag"}?}
const { sql, authBot, route, body, str } = require('../_lib');
module.exports = route(['PATCH'], authBot, async (req, res) => {
  const id = String(req.query.id || '');
  if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'ID inválido' });
  const b = body(req);
  if (!['open', 'claimed', 'closed'].includes(b.status)) return res.status(400).json({ error: 'status inválido' });
  const cid = b.claimed_by ? str(b.claimed_by.id, 30) : null;
  const ctag = b.claimed_by ? str(b.claimed_by.tag, 100) : null;
  await sql`UPDATE tickets SET status = ${b.status}::text,
      claimed_by_id = COALESCE(${cid}::text, claimed_by_id),
      claimed_by_tag = COALESCE(${ctag}::text, claimed_by_tag),
      closed_at = CASE WHEN ${b.status}::text = 'closed' THEN NOW() ELSE closed_at END
    WHERE id = ${id}::int`;
  res.status(200).json({ ok: true });
});
