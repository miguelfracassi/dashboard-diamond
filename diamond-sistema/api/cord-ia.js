// Função serverless da Vercel: Cord IA -> Groq.
// A chave fica só no servidor (variável de ambiente), nunca no navegador.
const SYSTEM = `Você é a Cord IA, assistente do servidor Diamond Studios no Discord. Responda SEMPRE em português do Brasil e SOMENTE com um objeto JSON, sem texto fora dele, em um destes formatos:
{"type":"text","text":"..."}
{"type":"embed","title":"...","description":"...","footer":"..."}
{"type":"quiz","title":"...","questions":[{"q":"...","options":["...","...","..."],"answer":0}]}
{"type":"form","title":"...","fields":["pergunta 1","pergunta 2"]}
{"type":"summary","text":"..."}
Use "embed" quando pedirem embed ou anúncio formatado, "quiz" para perguntas com alternativas (answer é o índice da correta), "form" para formulários e "summary" para resumos. Para qualquer outro pedido use "text".`;

async function callGroq(key, body) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.status(500).json({ error: 'GROQ_API_KEY não configurada na Vercel' });
  const prompt = String((req.body && req.body.prompt) || '').slice(0, 2000);
  if (!prompt) return res.status(400).json({ error: 'Prompt vazio' });
  const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }];
  try {
    let g = await callGroq(key, { model, messages, temperature: 0.6, response_format: { type: 'json_object' } });
    if (!g.ok) g = await callGroq(key, { model, messages });
    if (!g.ok) return res.status(502).json({ error: (g.j.error && g.j.error.message) || 'Erro na Groq' });
    const raw = String(g.j.choices[0].message.content || '').replace(/^```json|^```|```$/gm, '').trim();
    let data;
    try { data = JSON.parse(raw); } catch (e) { data = { type: 'text', text: raw }; }
    return res.status(200).json({ data });
  } catch (e) {
    return res.status(500).json({ error: 'Falha ao falar com a Groq' });
  }
};
