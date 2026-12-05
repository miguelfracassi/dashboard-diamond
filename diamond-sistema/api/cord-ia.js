// Função serverless da Vercel: proxy da Cord IA para a Groq.
// A chave fica só no servidor (variável de ambiente), nunca no navegador.
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  const key = process.env.GROQ_API_KEY;
  if (!key) return res.status(500).json({ error: 'GROQ_API_KEY não configurada' });
  const prompt = String((req.body && req.body.prompt) || '').slice(0, 2000);
  if (!prompt) return res.status(400).json({ error: 'Prompt vazio' });
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        temperature: 0.6,
        messages: [
          { role: 'system', content: 'Você é a Cord IA, assistente do servidor Diamond Studios no Discord. Responda em português do Brasil, de forma curta e objetiva. Crie textos, embeds, resumos de novos membros, formulários e quizzes quando pedido.' },
          { role: 'user', content: prompt }
        ]
      })
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: (j.error && j.error.message) || 'Erro na Groq' });
    return res.status(200).json({ text: j.choices[0].message.content });
  } catch (e) {
    return res.status(500).json({ error: 'Falha ao falar com a Groq' });
  }
};
