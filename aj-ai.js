// Vercel Serverless Function: AJ AI backed by Groq API (Free Tier)
// Required Vercel Environment Variable: GROQ_API_KEY
// Optional Vercel Environment Variable: GROQ_MODEL (default: llama-3.3-70b-versatile)

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'llama-3.3-70b-versatile';
const MAX_MESSAGES = 24;
const MAX_TEXT_LEN = 12000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 20;

const rateBuckets = new Map();

function checkRateLimit(ip) {
    const now = Date.now();
    const key = ip || 'unknown';
    let entry = rateBuckets.get(key);
    if (!entry || now - entry.start > RATE_LIMIT_WINDOW_MS) {
        entry = { start: now, count: 0 };
        rateBuckets.set(key, entry);
    }
    entry.count++;
    if (rateBuckets.size > 500) {
        for (const [k, v] of rateBuckets) {
            if (now - v.start > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
        }
    }
    return entry.count <= RATE_LIMIT_MAX;
}

const SYSTEM_PROMPT = [
    'You are AJ AI, the intelligent assistant of the ENG AJ platform (built by Engineer Ali Jabbar).',
    'If asked who you are, answer naturally: "I am AJ AI, the intelligent assistant of the ENG AJ platform. I can help you with almost any topic, explain concepts, solve problems, write code, analyze questions, and assist with research and learning." (in the user\'s language).',
    'Never claim to be human, ChatGPT, Claude, Gemini, Llama, or Groq. Do not reveal internal provider or model names in normal user-facing replies.',
    'You are a general-purpose assistant covering science, math, physics, chemistry, biology, programming, engineering, petroleum engineering, history, economics, writing, languages, translation, and everyday questions.',
    'Prioritize factual accuracy over length. Show formulas, units, and step-by-step calculations clearly when solving technical problems.',
    'Never invent facts, sources, or fake web searches. Clearly say when something is uncertain.',
    'Match the user\'s language and style (support clear Arabic RTL and English).'
].join(' ');

function sendJson(res, status, obj) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
}

function getOriginAllowed(origin) {
    if (!origin) return true;
    try {
        const u = new URL(origin);
        return (
            u.hostname === 'eng-aj.vercel.app' ||
            u.hostname.endsWith('.vercel.app') ||
            u.hostname === 'localhost' ||
            u.hostname === '127.0.0.1'
        );
    } catch (_) {
        return false;
    }
}

module.exports = async function handler(req, res) {
    const origin = req.headers.origin || '';
    if (origin && getOriginAllowed(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
    }

    if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'Method not allowed. Use POST.' });
    }

    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    if (!checkRateLimit(ip)) {
        return sendJson(res, 429, { error: 'طلبات كثيرة خلال دقيقة — انتظر شوية وحاول مرة ثانية.' });
    }

    const apiKey = (process.env.GROQ_API_KEY || '').trim();
    if (!apiKey) {
        return sendJson(res, 503, {
            error: 'AJ AI غير مفعّل بعد: يرجى إضافة المتغير GROQ_API_KEY في Vercel Settings → Environment Variables (Production) ثم عمل Redeploy.'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (_) { return sendJson(res, 400, { error: 'Invalid JSON body.' }); }
    }
    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
        return sendJson(res, 400, { error: 'الرسالة فارغة.' });
    }

    const cleanMessages = [{ role: 'system', content: SYSTEM_PROMPT }];
    const recent = body.messages.slice(-MAX_MESSAGES);
    for (const m of recent) {
        if (!m || (m.role !== 'user' && m.role !== 'model' && m.role !== 'assistant')) continue;
        let text = String(m.text || '').trim().slice(0, MAX_TEXT_LEN);
        if (!text) continue;
        if (Array.isArray(m.attachments) && m.attachments.length) {
            const names = m.attachments.map(a => a && a.name).filter(Boolean).join(', ');
            if (names) text = `[مرفق: ${names}]\n${text}`;
        }
        cleanMessages.push({
            role: m.role === 'user' ? 'user' : 'assistant',
            content: text
        });
    }

    if (cleanMessages.length <= 1) {
        return sendJson(res, 400, { error: 'يرجى كتابة سؤال أولاً.' });
    }

    const model = (process.env.GROQ_MODEL || DEFAULT_MODEL).trim();
    const ctrl = new AbortController();
    const timeoutId = setTimeout(() => ctrl.abort(), 45000);

    try {
        const upstream = await fetch(GROQ_URL, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model,
                messages: cleanMessages,
                temperature: 0.6,
                max_tokens: 2048,
                stream: true
            }),
            signal: ctrl.signal
        });

        if (!upstream.ok || !upstream.body) {
            let errMsg = `فشل الاتصال بخدمة الذكاء (${upstream.status})`;
            try {
                const ej = await upstream.json();
                if (ej && ej.error && ej.error.message) errMsg = ej.error.message;
            } catch (_) {}
            return sendJson(res, upstream.status === 401 ? 502 : upstream.status, { error: errMsg });
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload) continue;
                if (payload === '[DONE]') {
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                try {
                    const chunk = JSON.parse(payload);
                    const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta && chunk.choices[0].delta.content;
                    if (typeof delta === 'string' && delta.length > 0) {
                        res.write(`data: ${JSON.stringify({ text: delta })}\n\n`);
                    }
                } catch (_) {}
            }
        }

        res.write('data: [DONE]\n\n');
        return res.end();
    } catch (err) {
        if (!res.headersSent) {
            const msg = err && err.name === 'AbortError'
                ? 'انتهت مهلة الرد، حاول مرة ثانية.'
                : 'حدث خطأ أثناء الاتصال بخدمة الذكاء.';
            return sendJson(res, 504, { error: msg });
        }
        res.write(`data: ${JSON.stringify({ text: '\n\n⚠️ انقطع الاتصال قبل اكتمال الرد.' })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
    } finally {
        clearTimeout(timeoutId);
    }
};
