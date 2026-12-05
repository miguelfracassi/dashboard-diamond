// POST {"password"} -> {"token"} (sessão de 12h para o painel)
const { secretOk, signSession, route, body, str } = require('../../api/_lib');
module.exports = route(['POST'], () => true, async (req, res) => {
  const p = str(body(req).password, 200) || '';
  if (!secretOk(p)) {
    await new Promise((r) => setTimeout(r, 400)); // freia tentativas em sequência
    return res.status(401).json({ error: 'Senha incorreta' });
  }
  res.status(200).json({ token: signSession() });
});
