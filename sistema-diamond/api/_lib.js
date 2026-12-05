// Utilitários compartilhados (arquivos com "_" não viram rotas na Vercel)
const { neon } = require('@neondatabase/serverless');
const crypto = require('crypto');

let _sql;
const sql = (...a) => (_sql = _sql || neon(process.env.DATABASE_URL))(...a);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const bearer = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
};

// Chave de API do bot (guardada como hash na tabela api_keys)
async function botKeyOk(req) {
  const k = bearer(req);
  if (!k) return false;
  const r = await sql`UPDATE api_keys SET last_used_at = NOW() WHERE key_hash = ${sha(k)} AND revoked = false RETURNING id`;
  return r.length > 0;
}
async function authBot(req, res) {
  if (await botKeyOk(req)) return true;
  res.status(401).json({ error: 'Chave de API inválida' });
  return false;
}
// Rotas de administração (até o painel ser ligado): segredo ADMIN_SECRET
function authAdmin(req, res) {
  const s = process.env.ADMIN_SECRET || '';
  const k = bearer(req);
  if (s && k && crypto.timingSafeEqual(Buffer.from(sha(k)), Buffer.from(sha(s)))) return true;
  res.status(401).json({ error: 'Não autorizado' });
  return false;
}
const route = (methods, auth, fn) => async (req, res) => {
  try {
    if (!methods.includes(req.method)) return res.status(405).json({ error: 'Método não permitido' });
    if (!(await auth(req, res))) return;
    await fn(req, res);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erro interno' });
  }
};
const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const str = (v, n = 500) => (v === undefined || v === null ? null : String(v).slice(0, n));
const json = (v) => JSON.stringify(v === undefined ? {} : v);

module.exports = { sql, sha, bearer, botKeyOk, authBot, authAdmin, route, body, str, json };
