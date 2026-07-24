const { createGunzip } = require('zlib');
const { readFile } = require('fs/promises');
const path = require('path');

// ─── Rate limiting ────────────────────────────────
const rateLimitMap = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, 60 * 60 * 1000);

function getRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    const resetAt = now + 2 * 60 * 60 * 1000;
    rateLimitMap.set(ip, { count: 0, resetAt });
    return { remaining: 10, resetAt };
  }
  return { remaining: Math.max(0, 10 - entry.count), resetAt: entry.resetAt };
}

function consumeRateLimit(ip) {
  const now = Date.now();
  let entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 2 * 60 * 60 * 1000 };
    rateLimitMap.set(ip, entry);
  }
  entry.count++;
  return { remaining: Math.max(0, 10 - entry.count), resetAt: entry.resetAt };
}

// ─── Load chat data ────────────────────────────────
let chatData = null;

async function loadChat() {
  if (chatData) return chatData;
  const dataDir = path.join(__dirname, '..', 'data');
  try {
    const buf = await readFile(path.join(dataDir, 'chat.json.gz'));
    const zlib = require('zlib');
    const decompressed = zlib.gunzipSync(buf);
    chatData = JSON.parse(decompressed.toString());
    return chatData;
  } catch (e) {
    const raw = await readFile(path.join(dataDir, 'chat.json'), 'utf-8');
    chatData = JSON.parse(raw);
    return chatData;
  }
}

// ─── Date extraction ───────────────────────────────
const MONTHS_PT = {
  'janeiro':'01','fevereiro':'02','março':'03','abril':'04',
  'maio':'05','junho':'06','julho':'07','agosto':'08',
  'setembro':'09','outubro':'10','novembro':'11','dezembro':'12'
};

function extractDates(question) {
  const q = question.toLowerCase();
  const dates = [];
  const ptDateRegex = /(\d{1,2})\s+de\s+(\w+)(?:\s+de\s+(\d{4}))?/g;
  let match;
  while ((match = ptDateRegex.exec(q)) !== null) {
    const day = match[1].padStart(2, '0');
    const monthStr = match[2].toLowerCase();
    const year = match[3] || '2025';
    const month = MONTHS_PT[monthStr];
    if (month) dates.push(`${year}-${month}-${day}`);
  }
  const brDateRegex = /(\d{2})\/(\d{2})\/(\d{4})/g;
  while ((match = brDateRegex.exec(q)) !== null) {
    dates.push(`${match[3]}-${match[2]}-${match[1]}`);
  }
  return [...new Set(dates)];
}

function findRelevantDays(question, days) {
  const q = question.toLowerCase();
  const dateKeys = extractDates(question);
  if (dateKeys.length > 0) return days.filter(d => dateKeys.includes(d.d));
  const now = new Date();
  if (q.includes('ontem')) {
    const y = new Date(now); y.setDate(y.getDate()-1);
    return days.filter(d => d.d === y.toISOString().split('T')[0]);
  }
  if (q.includes('semana')) {
    const w = new Date(now); w.setDate(w.getDate()-7);
    return days.filter(d => d.d >= w.toISOString().split('T')[0]);
  }
  if (q.includes('mês') || q.includes('mes')) {
    const m = new Date(now); m.setMonth(m.getMonth()-1);
    return days.filter(d => d.d >= m.toISOString().split('T')[0]);
  }
  return days.slice(-3);
}

// ─── DeepSeek API ──────────────────────────────────
async function askDeepSeek(question, contextDays) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY nao configurada');

  let context = '';
  for (const day of contextDays.slice(0, 3)) {
    const dateStr = new Date(day.d + 'T12:00:00').toLocaleDateString('pt-BR', {
      day: 'numeric', month: 'long', year: 'numeric'
    });
    context += `
=== ${dateStr} (${day.n} msgs) ===
`;
    context += `Quem mais falou: ${day.p.join(', ')}

`;
    const msgs = day.msgs.slice(-40);
    for (const m of msgs) {
      context += `[${m.t}] ${m.s}: ${m.m}
`;
    }
  }

  const systemPrompt = `Você é um assistente romântico que analisa conversas de WhatsApp de um casal (Luan e Bia).
Responda em português brasileiro, com um tom doce, carinhoso e apaixonado.
Use as mensagens fornecidas como contexto para responder.
Seja fofo e emotivo, destacando momentos especiais, declarações de amor, planos juntos, etc.
Se não souber algo, seja honesto de forma carinhosa.`;

  const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'deepseek-v4-flash',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Contexto das conversas:
${context}

Pergunta: ${question}` }
      ],
      max_tokens: 1000,
      temperature: 0.9,
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`DeepSeek error ${response.status}: ${errText}`);
  }
  const data = await response.json();
  return data.choices[0].message.content;
}

// ─── Vercel handler ────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Metodo nao permitido' });
  
  const { question } = req.body;
  if (!question || question.trim().length === 0)
    return res.status(400).json({ error: 'Envie uma pergunta valida' });
  if (question.length > 500)
    return res.status(400).json({ error: 'Pergunta muito longa (max 500 chars)' });
  
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  const { remaining } = getRateLimit(ip);
  if (remaining <= 0)
    return res.status(429).json({ error: 'Limite de 10 perguntas atingido. Aguarde 2 horas.', remaining: 0 });
  
  try {
    const chat = await loadChat();
    const relevantDays = findRelevantDays(question, chat.days);
    if (relevantDays.length === 0) {
      consumeRateLimit(ip);
      return res.json({ answer: 'Nao encontrei conversas relevantes pra sua pergunta. Tenta ser mais especifico!', remaining: getRateLimit(ip).remaining - 1 });
    }
    
    const answer = await askDeepSeek(question, relevantDays);
    const rateInfo = consumeRateLimit(ip);
    return res.json({ answer, remaining: rateInfo.remaining, resetAt: rateInfo.resetAt, dates_analyzed: relevantDays.map(d => d.d) });
  } catch (error) {
    console.error('Error:', error);
    const rateInfo = consumeRateLimit(ip);
    return res.status(500).json({ error: 'Erro ao processar sua pergunta. Tenta de novo!' });
  }
};
