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
// Sessão do painel: token assinado (HMAC) com validade de 12h, sem tabela extra
const SESSION_MS = 30 * 24 * 3600 * 1000; // 30 dias; trocar o ADMIN_SECRET invalida todas as sessões
const hmac = (s) => crypto.createHmac('sha256', process.env.ADMIN_SECRET || '').update(s).digest('hex');
function signSession() {
  const exp = Date.now() + SESSION_MS;
  return exp + '.' + hmac('s:' + exp);
}
function sessionOk(tok) {
  if (!process.env.ADMIN_SECRET) return false;
  const [exp, sig] = String(tok).split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const a = Buffer.from(sig), b = Buffer.from(hmac('s:' + exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const secretOk = (v) => {
  const s = process.env.ADMIN_SECRET || '';
  return !!(s && v && crypto.timingSafeEqual(Buffer.from(sha(v)), Buffer.from(sha(s))));
};
// Rotas de administração: aceitam o ADMIN_SECRET (curl) ou o token de sessão do painel
function authAdmin(req, res) {
  const k = bearer(req);
  if (k && (secretOk(k) || sessionOk(k))) return true;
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

module.exports = { sql, sha, bearer, botKeyOk, authBot, authAdmin, secretOk, signSession, route, body, str, json };
