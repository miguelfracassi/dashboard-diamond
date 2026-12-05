// Admin: GET -> status do bot (heartbeat) e contadores para a visão geral
const { sql, authAdmin, route } = require('../../api/_lib');
module.exports = route(['GET'], authAdmin, async (req, res) => {
  const [hb, t, e] = await Promise.all([
    sql`SELECT data, updated_at FROM heartbeat WHERE id = 1`,
    sql`SELECT COUNT(*)::int AS n FROM tickets WHERE status <> 'closed'`,
    sql`SELECT COUNT(*)::int AS n FROM events`,
  ]);
  const at = hb[0] ? new Date(hb[0].updated_at).getTime() : 0;
  res.status(200).json({
    online: Date.now() - at < 90000, // o bot envia heartbeat a cada 30s
    updated_at: hb[0] ? hb[0].updated_at : null,
    heartbeat: hb[0] ? hb[0].data : null,
    tickets_open: t[0].n,
    events_total: e[0].n,
  });
});
