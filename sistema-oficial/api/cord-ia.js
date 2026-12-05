// Função serverless da Vercel: proxy da Cord IA para a Groq.
// A chave fica só no servidor (variável de ambiente), nunca no navegador.
// Painel (sem chave): devolve {text}. Bot (com chave de API): devolve {text, data:{type,...}}.
const { botKeyOk } = require('./_lib');

const FORMATOS = `Responda SOMENTE com um JSON válido, sem markdown, em UM destes formatos:
{"type":"text","text":""}
{"type":"embed","title":"","description":"","footer":""}
{"type":"quiz","title":"","questions":[{"q":"","options":["",""],"answer":0}]}
{"type":"form","title":"","fields":["Campo 1","Campo 2"]}
{"type":"summary","text":""}
Use "summary" para resumos de novos membros e "text" quando nenhum outro formato servir. "answer" é o índice (começando em 0) da opção correta.`;

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.status(500).json({ error: 'GROQ_API_KEY não configurada' });
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  const prompt = String(b.prompt || '').slice(0, 2000);
  if (!prompt) return res.status(400).json({ error: 'Prompt vazio' });

  let isBot = false;
  try { isBot = await botKeyOk(req); } catch (e) { isBot = false; }

  let user = prompt;
  const members = b.context && Array.isArray(b.context.recent_members) ? b.context.recent_members.slice(0, 100) : null;
  if (members) user += '\n\nNovos membros (últimas 24h): ' + JSON.stringify(members).slice(0, 6000);

  const system = 'Você é a Cord IA, assistente do servidor Diamond Studios no Discord. Responda em português do Brasil, de forma curta e objetiva. Crie textos, embeds, resumos de novos membros, formulários e quizzes quando pedido.' + (isBot ? '\n\n' + FORMATOS : '');

  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        temperature: 0.6,
        ...(isBot ? { response_format: { type: 'json_object' } } : {}),
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
      })
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'Erro na Groq' });
    const text = j.choices[0].message.content;
    if (!isBot) return res.status(200).json({ text });
    let data;
    try { data = JSON.parse(text); } catch (e) { data = { type: 'text', text }; }
    if (!data || typeof data !== 'object' || !data.type) data = { type: 'text', text: String(text) };
    return res.status(200).json({ text, data });
  } catch (e) {
    return res.status(500).json({ error: 'Falha ao falar com a Groq' });
  }
};
