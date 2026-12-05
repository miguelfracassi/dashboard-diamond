// Admin: POST {"name"} cria chave (aparece uma única vez) | GET lista | DELETE?id=N revoga
const crypto = require('crypto');
const { sql, sha, authAdmin, route, body, str } = require('../../api/_lib');
module.exports = route(['GET', 'POST', 'DELETE'], authAdmin, async (req, res) => {
  if (req.method === 'POST') {
    const key = 'sk_live_' + crypto.randomBytes(24).toString('hex');
    const name = str(body(req).name, 60) || 'Bot';
    await sql`INSERT INTO api_keys (name, prefix, key_hash) VALUES (${name}, ${key.slice(0, 12)}, ${sha(key)})`;
    return res.status(200).json({ key, aviso: 'Copie agora, ela não será exibida de novo.' });
  }
  if (req.method === 'DELETE') {
    const id = String(req.query.id || '');
    if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'ID inválido' });
    await sql`UPDATE api_keys SET revoked = true WHERE id = ${id}::int`;
    return res.status(200).json({ ok: true });
  }
  const r = await sql`SELECT id, name, prefix, revoked, created_at, last_used_at FROM api_keys ORDER BY id DESC`;
  res.status(200).json(r);
});
