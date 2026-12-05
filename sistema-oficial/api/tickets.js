// POST /api/tickets -> abre ticket e devolve {"id": N}
const { sql, authBot, route, body, str } = require('./_lib');
module.exports = route(['POST'], authBot, async (req, res) => {
  const b = body(req);
  const src = b.source === 'shop' ? 'shop' : 'attendance';
  const r = await sql`INSERT INTO tickets (guild_id, channel_id, opener_id, opener_tag, category, reason, source, product_id)
    VALUES (${str(b.guild_id, 30)}, ${str(b.channel_id, 30)}, ${str(b.opener_id, 30)}, ${str(b.opener_tag, 100)},
            ${str(b.category, 100)}, ${str(b.reason, 1000)}, ${src}, ${str(b.product_id, 60)})
    RETURNING id`;
  res.status(200).json({ id: r[0].id });
});
