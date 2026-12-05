// GET /api/bot/config -> configuração completa do bot
const { sql, authBot, route } = require('../_lib');
module.exports = route(['GET'], authBot, async (req, res) => {
  const r = await sql`SELECT data FROM bot_config WHERE id = 1`;
  res.status(200).json(r[0] ? r[0].data : {});
});
