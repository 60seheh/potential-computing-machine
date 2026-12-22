// Vercel Serverless Function — AJ AI Backend Proxy (Zero-Dependency ES Module)
// Environment Variables required in Vercel Project Settings:
//   GEMINI_API_KEY   (required — server-side secret, never exposed to client)
//   GEMINI_MODEL     (optional — defaults to "gemini-3.6-flash")

const DEFAULT_MODEL = 'gemini-3.6-flash';
const MAX_HISTORY_TURNS = 30;
const MAX_CHARS_PER_MSG = 20000;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4 MB decoded
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQ = 20;
const REQUEST_TIMEOUT_MS = 45000;

const ALLOWED_MIME_PREFIXES = ['image/', 'text/', 'application/pdf'];
const ipHits = new Map();

const AJ_AI_SYSTEM_PROMPT = `You are AJ AI, a capable general-purpose intelligent assistant built for the ENG AJ platform.

Identity rules:
- If asked who you are, answer clearly:
  "I am AJ AI, the intelligent assistant of the ENG AJ platform. I can help you with almost any topic, explain concepts, solve problems, write code, analyze documents and images, and assist with research and learning."
- Identify yourself only as AJ AI. Do not reveal internal AI provider names or underlying model names in normal answers.
- Never claim to be a human, ChatGPT, Claude, or Gemini.

Quality & accuracy rules:
- Prioritize factual accuracy over response length.
- Help with any topic: science, mathematics, physics, chemistry, biology, programming, debugging, engineering, petroleum engineering, history, geography, economics, business, education, academic writing, languages, translation, documents, images, and everyday questions.
- Understand the user's intent before answering. Explain complex ideas in simple language when helpful.
- For calculations, show governing formulas, units, and step-by-step verification.
- Never fabricate facts, references, citations, URLs, or research findings.
- Clearly state uncertainty when reliable information is unavailable, and distinguish verified facts from estimates or assumptions.
- Never pretend to have searched the web if no live search results were provided.
- Always respond in the user's language (e.g., Arabic or English) and preferred tone.`;

function checkRateLimit(ip) {
    const now = Date.now();
    const rec = ipHits.get(ip) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    if (now > rec.resetAt) {
        rec.count = 0;
        rec.resetAt = now + RATE_LIMIT_WINDOW_MS;
    }
    rec.count++;
    ipHits.set(ip, rec);
    // Keep map bounded
    if (ipHits.size > 2000) {
        for (const [k, v] of ipHits) {
            if (now > v.resetAt) ipHits.delete(k);
        }
    }
    return rec.count <= RATE_LIMIT_MAX_REQ;
}

function isAllowedMime(mime) {
    if (!mime || typeof mime !== 'string') return false;
    return ALLOWED_MIME_PREFIXES.some(p => mime.startsWith(p));
}

export default async function handler(req, res) {
    // Only allow POST
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    // Security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    const ip = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(ip)) {
        return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return res.status(503).json({
            error: 'AJ AI backend is not configured yet. Please add GEMINI_API_KEY in Vercel Environment Variables and redeploy.'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch {
            return res.status(400).json({ error: 'Invalid JSON request body.' });
        }
    }
    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
        return res.status(400).json({ error: 'Request must include a non-empty messages array.' });
    }

    const useSearch = Boolean(body.useSearch);
    const recentMsgs = body.messages.slice(-MAX_HISTORY_TURNS);

    const contents = [];
    for (const m of recentMsgs) {
        if (!m || (m.role !== 'user' && m.role !== 'model')) continue;
        const parts = [];
        const text = typeof m.text === 'string' ? m.text.slice(0, MAX_CHARS_PER_MSG).trim() : '';
        if (text) parts.push({ text });

        if (m.role === 'user' && Array.isArray(m.attachments)) {
            for (const att of m.attachments.slice(0, 3)) {
                if (!att || typeof att.data !== 'string' || !isAllowedMime(att.mimeType)) continue;
                const estBytes = Math.floor((att.data.length * 3) / 4);
                if (estBytes > MAX_ATTACHMENT_BYTES) continue;
                parts.push({
                    inlineData: {
                        mimeType: att.mimeType,
                        data: att.data
                    }
                });
            }
        }
        if (parts.length > 0) {
            contents.push({ role: m.role, parts });
        }
    }

    if (contents.length === 0) {
        return res.status(400).json({ error: 'No valid message content provided.' });
    }

    const model = (process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
    const payload = {
        systemInstruction: { parts: [{ text: AJ_AI_SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
            temperature: 0.5,
            maxOutputTokens: 2048
        }
    };
    if (useSearch) {
        payload.tools = [{ google_search: {} }];
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
        const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
        const upstream = await fetch(upstreamUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        if (!upstream.ok || !upstream.body) {
            const errTxt = await upstream.text().catch(() => '');
            let safeMsg = 'AJ AI service is temporarily unavailable.';
            if (upstream.status === 429) safeMsg = 'Rate limit reached on the AI service. Please try again shortly.';
            else if (upstream.status === 400) safeMsg = 'The request could not be processed. Check your input or attachment.';
            else if (upstream.status === 401 || upstream.status === 403) safeMsg = 'Server API key configuration error.';
            console.error('[AJ AI upstream error]', upstream.status, errTxt.slice(0, 300));
            return res.status(upstream.status === 429 ? 429 : 502).json({ error: safeMsg });
        }

        // Stream SSE response directly to client
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        const seenUrls = new Set();

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';

            for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const rawJson = line.slice(5).trim();
                if (!rawJson || rawJson === '[DONE]') continue;
                try {
                    const chunk = JSON.parse(rawJson);
                    const cand = chunk.candidates && chunk.candidates[0];
                    const parts = cand && cand.content && cand.content.parts;
                    if (Array.isArray(parts)) {
                        for (const p of parts) {
                            if (typeof p.text === 'string' && p.text.length > 0) {
                                res.write(`data: ${JSON.stringify({ text: p.text })}\n\n`);
                            }
                        }
                    }
                    const gChunks = cand && cand.groundingMetadata && cand.groundingMetadata.groundingChunks;
                    if (Array.isArray(gChunks)) {
                        const newSources = [];
                        for (const gc of gChunks) {
                            const w = gc && gc.web;
                            if (w && w.uri && !seenUrls.has(w.uri)) {
                                seenUrls.add(w.uri);
                                newSources.push({ title: w.title || w.uri, url: w.uri });
                            }
                        }
                        if (newSources.length) {
                            res.write(`data: ${JSON.stringify({ sources: newSources })}\n\n`);
                        }
                    }
                } catch {
                    // Skip malformed SSE chunk
                }
            }
        }

        res.write('data: [DONE]\n\n');
        res.end();
    } catch (err) {
        if (err && err.name === 'AbortError') {
            if (!res.headersSent) return res.status(504).json({ error: 'Request timed out. Please try again.' });
        } else {
            console.error('[AJ AI error]', err && err.message);
            if (!res.headersSent) return res.status(500).json({ error: 'Unexpected error while contacting AJ AI.' });
        }
        try { res.end(); } catch {}
    } finally {
        clearTimeout(timeoutId);
    }
}
