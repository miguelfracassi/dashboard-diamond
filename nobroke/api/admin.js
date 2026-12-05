// Uma única função para todas as rotas /api/admin/* (o plano Hobby da Vercel limita a 12 funções).
// vercel.json reescreve /api/admin/:action para /api/admin?action=:action
const H = {
  keys: require('../lib/admin/keys'),
  config: require('../lib/admin/config'),
  jobs: require('../lib/admin/jobs'),
  login: require('../lib/admin/login'),
  status: require('../lib/admin/status'),
};
module.exports = (req, res) => {
  let a = req.query && req.query.action;
  if (!a) { const m = String(req.url || '').split('?')[0].match(/\/admin\/([a-z]+)/); a = m && m[1]; }
  const h = Object.prototype.hasOwnProperty.call(H, a) ? H[a] : null;
  if (!h) return res.status(404).json({ error: 'Rota não encontrada' });
  return h(req, res);
};
