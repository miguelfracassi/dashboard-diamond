// POST /api/sales -> venda confirmada (alimenta /faturamento)
const { sql, authBot, route, body, str } = require('./_lib');
module.exports = route(['POST'], authBot, async (req, res) => {
  const b = body(req);
  const tid = /^\d+$/.test(String(b.ticket_id)) ? Number(b.ticket_id) : null;
  const r = await sql`INSERT INTO sales (ticket_id, product_id, name, price_type, value, currency, payer_id, confirmed_by)
    VALUES (${tid}, ${str(b.product_id, 60)}, ${str(b.name, 200)}, ${str(b.price_type, 30)}, ${str(b.value, 40)},
            ${str(b.currency, 10)}, ${str(b.payer_id, 30)}, ${str(b.confirmed_by, 30)})
    RETURNING id`;
  res.status(200).json({ id: r[0].id });
});
