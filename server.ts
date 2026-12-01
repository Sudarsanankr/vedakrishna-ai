import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '1mb' }));

// Add your own frontend origin(s) to ALLOWED_ORIGINS in Render if needed.
const defaultOrigins = [
  'https://sudarsanankr.github.io',
  'https://vedakrishnaai.pages.dev'
];
const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || defaultOrigins.join(','))
    .split(',').map(v => v.trim()).filter(Boolean)
);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const apiKey = process.env.GEMINI_API_KEY;
const youtubeApiKey = process.env.YOUTUBE_API_KEY;
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = rateBuckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(ip, bucket);
    }
    bucket.count++;
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - bucket.count)));
    if (bucket.count > maxRequests) {
      return res.status(429).json({ error: 'കുറച്ച് സമയം കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കുക. Too many requests.' });
    }
    next();
  };
}

// Small in-memory cache reduces repeat YouTube searches and API quota use.
const youtubeCache = new Map<string, { expiresAt: number; data: any }>();

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    geminiConfigured: Boolean(apiKey),
    youtubeConfigured: Boolean(youtubeApiKey)
  });
});

// Public Gemini chat: visitors never send or see the server API key.
app.post('/api/chat', rateLimit(20, 60_000), async (req, res) => {
  try {
    const { messages, persona = 'krishna_malayalam', languageMode = 'malayalam' } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required.' });
    }
    if (!ai) return res.status(503).json({ error: 'Gemini server key is not configured.' });

    const safeMessages = messages.slice(-16).map((m: any) => ({
      role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user',
      parts: [{ text: String(m?.content || '').slice(0, 6000) }]
    })).filter((m: any) => m.parts[0].text.trim());

    if (!safeMessages.length) return res.status(400).json({ error: 'Message is empty.' });

    const personaText = persona === 'krishna_malayalam'
      ? `You are VedaKrishna, a respectful AI learning assistant about Lord Krishna, Bhagavad Gita, Mahabharata, Srimad Bhagavatam and Vaishnava traditions. Do not claim to literally be Lord Krishna. Be accurate, compassionate, and distinguish scripture from later tradition. Never invent quotations or verse references.`
      : `You are VedaKrishna, a careful spiritual and Vedic knowledge assistant. Do not claim to be a deity. Be accurate and respectful.`;

    const languageText = languageMode === 'english'
      ? 'Answer in clear English.'
      : languageMode === 'bilingual'
        ? 'Answer in Malayalam and English.'
        : 'Answer in natural Malayalam script.';

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: safeMessages,
      config: {
        systemInstruction: `${personaText}\n${languageText}`,
        temperature: 0.5,
        maxOutputTokens: 2200
      }
    });
    const answer = response.text;
    if (!answer) return res.status(502).json({ error: 'Gemini returned an empty response. Please retry.' });
    return res.json({ text: answer, model: GEMINI_MODEL });
  } catch (error: any) {
    console.error('Chat API error:', error?.message || error);
    const status = Number(error?.status) || 502;
    return res.status(status >= 400 && status < 600 ? status : 502).json({
      error: 'AI ഇപ്പോൾ മറുപടി നൽകാൻ കഴിയുന്നില്ല. കുറച്ച് കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കുക.'
    });
  }
});

// YouTube public-video search: the API key remains on Render, never in the browser.
app.get('/api/youtube/search', rateLimit(15, 60_000), async (req, res) => {
  try {
    if (!youtubeApiKey) {
      return res.status(503).json({ error: 'YouTube server key is not configured on Render.' });
    }
    const q = String(req.query.q || '').trim().slice(0, 120);
    if (!q) return res.status(400).json({ error: 'Search query is required.' });

    const maxResults = Math.min(18, Math.max(1, Number(req.query.maxResults) || 18));
    const cacheKey = `${q.toLowerCase()}|${maxResults}`;
    const cached = youtubeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return res.json(cached.data);

    const url = new URL('https://www.googleapis.com/youtube/v3/search');
    url.search = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      maxResults: String(maxResults),
      safeSearch: 'strict',
      regionCode: 'IN',
      relevanceLanguage: 'ml',
      q,
      key: youtubeApiKey
    }).toString();

    const ytResponse = await fetch(url);
    const data: any = await ytResponse.json();
    if (!ytResponse.ok) {
      console.error('YouTube API error:', data?.error?.message || ytResponse.status);
      return res.status(502).json({ error: 'YouTube തിരച്ചിൽ ഇപ്പോൾ ലഭ്യമല്ല. API enable ചെയ്തിട്ടുണ്ടോ, quota ബാക്കിയുണ്ടോ എന്ന് പരിശോധിക്കുക.' });
    }

    const result = { items: data.items || [], nextPageToken: data.nextPageToken || null };
    youtubeCache.set(cacheKey, { expiresAt: Date.now() + 60_000, data: result });
    return res.json(result);
  } catch (error: any) {
    console.error('YouTube search error:', error?.message || error);
    return res.status(502).json({ error: 'YouTube തിരച്ചിലിൽ താൽക്കാലിക പ്രശ്നം. വീണ്ടും ശ്രമിക്കുക.' });
  }
});

// Keep the other API routes available for the existing app.
app.post('/api/dilemma', rateLimit(10, 60_000), async (req, res) => {
  try {
    const { dilemma, lifeDomain = 'General Life' } = req.body || {};
    if (!dilemma) return res.status(400).json({ error: 'Dilemma description is required.' });
    if (!ai) return res.status(503).json({ error: 'Gemini server key is not configured.' });
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: `Analyze this life dilemma using Bhagavad Gita teachings. Domain: ${lifeDomain}. Dilemma: ${String(dilemma).slice(0, 5000)}. Respond with practical, respectful advice in Malayalam.`,
      config: { temperature: 0.5, maxOutputTokens: 1800 }
    });
    return res.json({ text: response.text || '' });
  } catch (error: any) {
    console.error('Dilemma API error:', error?.message || error);
    return res.status(502).json({ error: 'Dilemma guidance is temporarily unavailable.' });
  }
});

app.post('/api/shloka-insight', rateLimit(10, 60_000), async (req, res) => {
  try {
    const { chapter, verse, shlokaText = '' } = req.body || {};
    if (!chapter || !verse) return res.status(400).json({ error: 'Chapter and verse are required.' });
    if (!ai) return res.status(503).json({ error: 'Gemini server key is not configured.' });
    const prompt = `Explain Bhagavad Gita chapter ${chapter}, verse ${verse}. Text: ${String(shlokaText).slice(0, 2000)}. Explain key Sanskrit terms, traditional interpretations and practical application in Malayalam.`;
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: prompt,
      config: { temperature: 0.5, maxOutputTokens: 1800 }
    });
    return res.json({ analysis: response.text || '' });
  } catch (error: any) {
    console.error('Shloka API error:', error?.message || error);
    return res.status(502).json({ error: 'Shloka insight is temporarily unavailable.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: process.env.DISABLE_HMR !== 'true' },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => res.sendFile(path.resolve(__dirname, 'dist', 'index.html')));
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VedaKrishna server running on port ${PORT}`);
  });
}

startServer();
