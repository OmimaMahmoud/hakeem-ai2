'use strict';
/**
 * Hakeem AI – server-side proxy to the Google Gemini API.
 *
 * API keys live ONLY on the server (environment variables and/or the encrypted key store managed from
 * the Ministry admin screen — see lib/aikeys.js). They are never sent to, or readable from, the browser.
 * Several keys can be configured: requests rotate over the healthy keys and fail over to the next key
 * automatically when one fails.
 *
 * Works unchanged as a Vercel Serverless Function (api/ai.js) and behind the
 * bundled zero-dependency Node server (server.js).
 */

const pool = require('../lib/aikeys');

const API_BASE = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
// Tried in order; a model that answers 404 (retired / not available to this key) falls through to the next.
const MODELS = (process.env.GEMINI_MODEL || 'gemini-3.6-flash,gemini-3.5-flash,gemini-flash-latest,gemini-2.5-flash').split(',').map(s => s.trim()).filter(Boolean);
const MAX_TOKENS = intEnv('AI_MAX_TOKENS', 4096, 256, 8192); // Gemini counts internal "thinking" tokens in this budget
let preferred = 0; // index of the last model that worked
const RATE_LIMIT_PER_MIN = intEnv('AI_RATE_LIMIT_PER_MIN', 30, 1, 1000);
const UPSTREAM_TIMEOUT_MS = 25000; // total budget for one request, across all keys and models
const ATTEMPT_MS = 12000;          // one attempt when other keys are available to fail over to

const MAX_BODY_BYTES = 200 * 1024;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 8000;
const MAX_SYSTEM_CHARS = 6000;
const MAX_TOTAL_CHARS = 30000;

// Server-owned policy. The browser can only add session context after it.
const BASE_SYSTEM = [
  'أنت المساعد الذكي داخل نظام "ترابط حكيم AI" للسجل الصحي الموحد في الجمهورية اليمنية.',
  'أجب بالعربية الفصحى المبسطة وبأسلوب مهني موجز ودقيق، ما لم يطلب المستخدم لغة أخرى.',
  'أنت أداة دعم قرار ولا تغني عن تقدير الطبيب أو الصيدلي أو الجهة الصحية المختصة.',
  'اعتمد فقط على البيانات الواردة في السياق، ولا تخترع قيماً أو تشخيصات أو أدوية غير موجودة فيه؛ وإن نقصت المعلومة فاذكر ذلك صراحة.',
  'التزم بصلاحيات دور المستخدم الحالي ولا تكشف بيانات خارج نطاقه.',
  'عند طلب مخرجات بصيغة JSON فأعد JSON صالحاً فقط دون أي نص إضافي.',
  'اقتصر على المجال الصحي وتشغيل النظام؛ وإن طُلب منك ما هو خارج ذلك فاعتذر باختصار.'
].join('\n');

// Best-effort, per-instance limiter (serverless instances do not share memory).
const hits = new Map();

function intEnv(name, def, min, max) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function send(res, status, body, extra) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extra) Object.keys(extra).forEach(k => res.setHeader(k, extra[k]));
  res.end(JSON.stringify(body));
}
const fail = (res, status, error, message, extra) => send(res, status, { error, message }, extra);

function allowedOrigins() {
  return (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** Same-origin requests are always allowed; other sites only if listed in ALLOWED_ORIGINS. */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return { ok: true, cors: null };
  const list = allowedOrigins();
  if (list.includes('*')) return { ok: true, cors: origin };
  if (list.includes(origin)) return { ok: true, cors: origin };
  let host = '';
  try { host = new URL(origin).host; } catch (_) { return { ok: false }; }
  const own = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host && host === own ? { ok: true, cors: null } : { ok: false };
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.start > 60000) hits.delete(k);
  const h = hits.get(ip);
  if (!h || now - h.start > 60000) { hits.set(ip, { start: now, n: 1 }); return 0; }
  h.n += 1;
  return h.n > RATE_LIMIT_PER_MIN ? Math.ceil((60000 - (now - h.start)) / 1000) : 0;
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
    try { return Promise.resolve(JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body))); }
    catch (_) { return Promise.reject({ status: 400, code: 'bad_request', msg: 'JSON غير صالح' }); }
  }
  return new Promise((resolve, reject) => {
    let size = 0, dead = false; const chunks = [];
    req.on('data', c => {
      if (dead) return; // keep draining so the client can still receive our 413 reply
      size += c.length;
      if (size > MAX_BODY_BYTES) { dead = true; chunks.length = 0; reject({ status: 413, code: 'too_large', msg: 'الطلب كبير جداً' }); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (_) { reject({ status: 400, code: 'bad_request', msg: 'JSON غير صالح' }); }
    });
    req.on('error', () => reject({ status: 400, code: 'bad_request', msg: 'تعذرت قراءة الطلب' }));
  });
}

/** Validates the browser payload and normalises it into what the API accepts. */
function normalise(body) {
  if (!body || typeof body !== 'object') return { error: 'الطلب غير صالح' };
  const ctx = typeof body.system === 'string' ? body.system.slice(0, MAX_SYSTEM_CHARS) : '';
  if (!Array.isArray(body.messages) || !body.messages.length) return { error: 'لا توجد رسائل' };
  if (body.messages.length > MAX_MESSAGES) return { error: 'عدد الرسائل كبير' };
  const out = []; let total = ctx.length;
  for (const m of body.messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') return { error: 'رسالة غير صالحة' };
    const text = m.content.trim();
    if (!text) continue;
    if (text.length > MAX_MESSAGE_CHARS) return { error: 'الرسالة طويلة جداً' };
    total += text.length;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + text; else out.push({ role: m.role, content: text });
  }
  if (total > MAX_TOTAL_CHARS) return { error: 'حجم المحادثة كبير جداً' };
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length || out[out.length - 1].role !== 'user') return { error: 'يجب أن تنتهي المحادثة برسالة من المستخدم' };
  return { system: ctx ? BASE_SYSTEM + '\n\nسياق الجلسة الحالية:\n' + ctx : BASE_SYSTEM, messages: out };
}

const SAFETY = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT']
  .map(c => ({ category: 'HARM_CATEGORY_' + c, threshold: 'BLOCK_ONLY_HIGH' })); // clinical text mentions drugs, injuries, etc.

function extractText(j) {
  const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
  return (Array.isArray(parts) ? parts : []).filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('').trim();
}

/** One HTTP attempt. Never throws. */
async function generate(key, model, body, ms) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body, signal: ctl.signal
    });
    if (r.ok) {
      const j = await r.json(), text = extractText(j);
      return { ok: true, text, why: (j.promptFeedback && j.promptFeedback.blockReason) || (j.candidates && j.candidates[0] && j.candidates[0].finishReason) || 'no text' };
    }
    let err = {}; try { err = (await r.json()).error || {}; } catch (_) {}
    return { ok: false, status: r.status, err, headers: r.headers };
  } catch (e) {
    return e && e.name === 'AbortError' ? { ok: false, status: 0, timeout: true } : { ok: false, status: 0, net: true, why: e && e.message };
  } finally { clearTimeout(timer); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const keyTag = k => `${k.label} (${pool.mask(k.key)})`;

/** Tries every usable key (rotating), and for each key every model, until one answers. */
async function callGemini(payload, ctx) {
  const started = Date.now();
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: payload.system }] },
    contents: payload.messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: MAX_TOKENS },
    safetySettings: SAFETY
  });
  const db = ctx && ctx.db, kinds = []; let sawEmpty = false;
  for (let pass = 0; pass < 2; pass++) {
    const keys = pool.candidates(db);
    if (!keys.length) return { ok: false, noKeys: true };
    let onlyTransient = true;
    for (const k of keys) {
      let next = false;
      for (let t = 0; t < MODELS.length && !next; t++) {
        const mi = (preferred + t) % MODELS.length, left = UPSTREAM_TIMEOUT_MS - (Date.now() - started);
        if (left < 1500) return { ok: false, timeout: true };
        const r = await generate(k.key, MODELS[mi], body, keys.length > 1 ? Math.min(left, ATTEMPT_MS) : left);
        if (r.ok && r.text) { pool.report(k.key, { ok: true }); preferred = mi; return { ok: true, text: r.text }; }
        if (r.ok) { sawEmpty = true; console.error('[ai] empty answer from', MODELS[mi], r.why); continue; } // blocked/empty: try the next model; the key is fine
        const c = pool.classify(r);
        console.error('[ai]', keyTag(k), MODELS[mi], r.status || (r.timeout ? 'timeout' : 'network'), c.kind, c.msg);
        if (c.kind === 'model') continue;                                   // retired / unavailable model: next model, same key
        if (c.kind === 'bad_request') return { ok: false, bad: true, msg: c.msg }; // the request itself is wrong: another key would not help
        pool.report(k.key, Object.assign({ ok: false }, c)); kinds.push(c.kind);
        if (c.kind !== 'transient') onlyTransient = false;
        next = true;                                                         // fail over to the next key
      }
    }
    if (sawEmpty && !kinds.length) return { ok: true, text: '' };
    if (!onlyTransient || Date.now() - started > 12000) break;              // retry the pass only for transient network/5xx problems
    await sleep(800);
  }
  return { ok: false, kinds };
}

/** Live check of one key (used by the admin screen). */
async function testKey(key) {
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'أجب بكلمة واحدة: تم' }] }], generationConfig: { maxOutputTokens: 32 } });
  for (const m of MODELS) {
    const r = await generate(key, m, body, 15000);
    if (r.ok) return { ok: true, model: m };
    const c = pool.classify(r);
    if (c.kind === 'model') continue;
    return { ok: false, kind: c.kind, msg: c.msg, retryAfterMs: c.retryAfterMs };
  }
  return { ok: false, kind: 'model', msg: 'لا يتوفر أي من النماذج المضبوطة لهذا المفتاح' };
}

async function handler(req, res, ctx) {
  const origin = originAllowed(req);
  if (origin.cors) {
    res.setHeader('Access-Control-Allow-Origin', origin.cors);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    if (!origin.ok) return fail(res, 403, 'forbidden_origin', 'مصدر غير مسموح');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.statusCode = 204; return res.end();
  }
  if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', 'الطريقة غير مسموحة', { Allow: 'POST, OPTIONS' });
  if (!origin.ok) return fail(res, 403, 'forbidden_origin', 'مصدر غير مسموح');

  if (!pool.hasKeys(ctx && ctx.db)) {
    console.error('[ai] no API key is configured (set GEMINI_API_KEY / GEMINI_API_KEYS, or add keys from the Ministry admin screen)');
    return fail(res, 503, 'not_configured', 'خدمة الذكاء الاصطناعي غير مهيأة على الخادم');
  }

  const wait = rateLimited(clientIp(req));
  if (wait) return fail(res, 429, 'rate_limited', 'تم تجاوز حد الطلبات', { 'Retry-After': String(wait) });

  let body;
  try { body = await readBody(req); } catch (e) { return fail(res, e.status || 400, e.code || 'bad_request', e.msg || 'طلب غير صالح', e.status === 413 ? { Connection: 'close' } : undefined); }
  const n = normalise(body);
  if (n.error) return fail(res, 400, 'bad_request', n.error);

  const r = await callGemini(n, ctx);
  if (r.ok && r.text) return send(res, 200, { text: r.text });
  if (r.ok) return fail(res, 502, 'empty', 'رد فارغ من الخدمة');
  if (r.noKeys) return fail(res, 503, 'not_configured', 'خدمة الذكاء الاصطناعي غير مهيأة على الخادم');
  if (r.timeout) return fail(res, 504, 'timeout', 'انتهت مهلة الخدمة');
  if (r.bad) return fail(res, 502, 'upstream_error', 'تعذر الحصول على رد من الخدمة');
  const ks = r.kinds || [], has = k => ks.includes(k);
  if (!has('transient') && has('quota')) return fail(res, 429, 'rate_limited', 'الخدمة مشغولة حالياً', { 'Retry-After': '10' });
  if (ks.length && ks.every(k => k === 'location')) return fail(res, 503, 'location_unsupported', 'موقع الخادم غير مدعوم من Google');
  if (ks.length && ks.every(k => k === 'invalid' || k === 'billing')) return fail(res, 503, 'keys_invalid', 'مفاتيح الذكاء الاصطناعي غير صالحة');
  return fail(res, 502, 'upstream_error', 'تعذر الحصول على رد من الخدمة');
}

module.exports = handler;
module.exports.default = handler;
module.exports.testKey = testKey;
module.exports.MODELS = MODELS;
