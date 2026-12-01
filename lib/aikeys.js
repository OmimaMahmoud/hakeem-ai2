'use strict';
/**
 * Hakeem AI — Gemini API key pool.
 *
 * Keys come from two places:
 *   1. environment: GEMINI_API_KEY and/or GEMINI_API_KEYS (comma / space / newline separated)
 *   2. the admin screen (Ministry account): stored in the database, encrypted with AES-256-GCM
 *      (secret = $KEYS_SECRET, or an auto-generated file `.keys_secret` next to the database file).
 *
 * Strategy ("round-robin + circuit breaker + failover"):
 *   - requests are spread round-robin over the healthy keys (lower per-key rate-limit pressure);
 *   - a failing key is skipped immediately and the next one is tried inside the same request;
 *   - a key that fails is put on cooldown (invalid 30 min, quota = Google's retry delay, location 5 min,
 *     repeated network/5xx errors 30-120 s) and comes back automatically; keys on cooldown are only used
 *     as a last resort so a request never fails just because every key happens to be cooling down;
 *   - health is kept in memory only (a restart gives every key a fresh chance).
 * The full key never leaves the server: the admin screen only ever receives a masked form.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SETTING = 'ai_keys';
const health = new Map(); // fingerprint -> state
let rr = 0;               // round-robin counter

const fp = key => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
const mask = key => (key && key.length > 12 ? key.slice(0, 6) + '…' + key.slice(-4) : '••••');
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

// ------------------------------------------------------------------ storage (database)
function getSetting(db, k) { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : null; }
function setSetting(db, k, v) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); }
function readStore(db) { try { const a = JSON.parse(getSetting(db, SETTING) || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; } }
function writeStore(db, a) { setSetting(db, SETTING, JSON.stringify(a)); }

// ------------------------------------------------------------------ encryption at rest
const secrets = new WeakMap();
const memSecret = crypto.randomBytes(32);
function secretFor(db) {
  if (process.env.KEYS_SECRET) return crypto.createHash('sha256').update(process.env.KEYS_SECRET).digest();
  if (!db) return memSecret;
  if (secrets.has(db)) return secrets.get(db);
  let s = memSecret;
  if (db.dataDir) {
    const f = path.join(db.dataDir, '.keys_secret');
    try { const b = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex'); if (b.length === 32) s = b; else throw new Error('bad'); }
    catch (_) { s = crypto.randomBytes(32); try { fs.mkdirSync(db.dataDir, { recursive: true }); fs.writeFileSync(f, s.toString('hex'), { mode: 0o600 }); } catch (e) { console.error('[ai-keys] could not write', f, e.message); } }
  }
  secrets.set(db, s); return s;
}
function encrypt(db, plain) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', secretFor(db), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decrypt(db, enc) {
  const b = Buffer.from(String(enc), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', secretFor(db), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// ------------------------------------------------------------------ all configured keys
function envKeys() {
  const raw = [process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEYS].filter(Boolean).join(',');
  return [...new Set(raw.split(/[\s,;]+/).map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean))];
}
function allKeys(db) {
  const out = [], seen = new Set();
  envKeys().forEach((k, i) => { const f = fp(k); seen.add(f); out.push({ id: 'env-' + f, source: 'env', label: 'متغير البيئة #' + (i + 1), key: k, enabled: true }); });
  if (db) readStore(db).forEach(r => {
    let k = '';
    try { k = decrypt(db, r.enc); } catch (_) { out.push({ id: r.id, source: 'db', label: r.label, key: '', enabled: r.enabled !== false, broken: true, addedAt: r.addedAt, addedBy: r.addedBy }); return; }
    const f = fp(k); if (seen.has(f)) return; seen.add(f);
    out.push({ id: r.id, source: 'db', label: r.label, key: k, enabled: r.enabled !== false, addedAt: r.addedAt, addedBy: r.addedBy });
  });
  return out;
}

// ------------------------------------------------------------------ health / circuit breaker
function H(f) {
  let h = health.get(f);
  if (!h) { h = { status: 'unknown', streak: 0, cooldownUntil: 0, ok: 0, fail: 0, lastOkAt: 0, lastErrAt: 0, lastErr: '' }; health.set(f, h); }
  return h;
}
const COOL = { invalid: 30 * 60e3, billing: 30 * 60e3, location: 5 * 60e3 };
/** r = { ok:true } | { ok:false, kind, msg, retryAfterMs } */
function report(key, r) {
  if (!key) return;
  const h = H(fp(key)), now = Date.now();
  if (r.ok) { h.status = 'ok'; h.streak = 0; h.cooldownUntil = 0; h.ok++; h.lastOkAt = now; return; }
  h.fail++; h.lastErrAt = now; h.lastErr = String(r.msg || r.kind || '').split(key).join(mask(key)).slice(0, 300);
  if (r.kind === 'transient') {
    h.streak++; h.status = 'degraded';
    if (h.streak >= 2) h.cooldownUntil = now + Math.min(120e3, 15e3 * h.streak);
    return;
  }
  h.streak = 0; h.status = r.kind;
  h.cooldownUntil = now + (r.kind === 'quota' ? clamp(r.retryAfterMs || 60e3, 15e3, 3600e3) : (COOL[r.kind] || 60e3));
}

/** Usable keys in the order they should be tried: healthy ones rotated round-robin, cooling ones last (soonest-ready first). */
function candidates(db) {
  const now = Date.now(), ready = [], cooling = [];
  allKeys(db).filter(k => k.enabled && k.key).forEach(k => (H(fp(k.key)).cooldownUntil > now ? cooling : ready).push(k));
  if (ready.length > 1) { const s = rr++ % ready.length; ready.push(...ready.splice(0, s)); }
  cooling.sort((a, b) => H(fp(a.key)).cooldownUntil - H(fp(b.key)).cooldownUntil);
  return ready.concat(cooling);
}
const hasKeys = db => allKeys(db).some(k => k.enabled && k.key);

// ------------------------------------------------------------------ classify an upstream failure
function retryMs(err, headers) {
  const h = headers && headers.get && headers.get('retry-after');
  if (h && /^\d+$/.test(h)) return parseInt(h, 10) * 1000;
  const d = err && Array.isArray(err.details) ? err.details.find(x => x && x.retryDelay) : null;
  const m = d && /^(\d+(?:\.\d+)?)s$/.exec(String(d.retryDelay));
  return m ? Math.round(parseFloat(m[1]) * 1000) : 0;
}
/** r = { status, err, headers, timeout, net } -> { kind, msg, retryAfterMs? }
 *  kind: invalid | billing | location | quota | model | bad_request | transient */
function classify(r) {
  const err = r.err || {}, up = String(err.message || '').slice(0, 200), st = String(err.status || ''), all = up + ' ' + st + ' ' + JSON.stringify(err.details || '').slice(0, 400);
  if (r.timeout) return { kind: 'transient', msg: 'انتهت مهلة الاتصال بخدمة Google' };
  if (!r.status) return { kind: 'transient', msg: 'تعذر الاتصال بخدمة Google (تحقق من الإنترنت أو الجدار الناري للخادم)' };
  if (r.status === 404) return { kind: 'model', msg: 'النموذج غير متاح لهذا المفتاح' };
  if (r.status === 429) {
    const daily = /PerDay|per day|daily/i.test(all);
    return { kind: 'quota', retryAfterMs: daily ? 3600e3 : retryMs(err, r.headers), msg: daily ? 'استُهلكت الحصة اليومية لهذا المفتاح' : 'تجاوز المفتاح حدّ الطلبات المسموح (حصة Google)' };
  }
  if (/location is not supported/i.test(all)) return { kind: 'location', msg: 'Google ترفض الطلب بسبب موقع الخادم (عنوان IP). شغّل الخادم في منطقة مدعومة' };
  if (r.status === 401 || r.status === 403 || /API key not valid|API_KEY_INVALID|API key expired|API_KEY_|PERMISSION_DENIED/i.test(all)) return { kind: 'invalid', msg: 'المفتاح غير صالح أو منتهي أو غير مفعّل لواجهة Gemini' + (up ? ' — ' + up : '') };
  if (r.status === 400 && /free tier|billing/i.test(all)) return { kind: 'billing', msg: 'الحساب يتطلب تفعيل الفوترة أو المستوى المجاني غير متاح في منطقتك' + (up ? ' — ' + up : '') };
  if (r.status === 400 || r.status === 413) return { kind: 'bad_request', msg: up || 'طلب غير مقبول' };
  return { kind: 'transient', msg: 'خطأ مؤقت من خدمة Google (' + r.status + ')' };
}

// ------------------------------------------------------------------ admin operations
const validFormat = k => /^[A-Za-z0-9_\-.]{20,256}$/.test(k);
function view(db) {
  const now = Date.now();
  return allKeys(db).map(k => {
    const h = k.key ? H(fp(k.key)) : null, cd = h && h.cooldownUntil > now ? Math.ceil((h.cooldownUntil - now) / 1000) : 0;
    let status = 'unknown';
    if (k.broken) status = 'broken'; else if (!k.enabled) status = 'disabled'; else if (cd) status = h.status; else if (h && h.status === 'ok') status = 'ok';
    else if (h && h.status === 'degraded') status = 'degraded';
    return { id: k.id, source: k.source, label: k.label, masked: k.key ? mask(k.key) : '—', enabled: k.enabled, status, cooldownSec: cd,
      ok: h ? h.ok : 0, fail: h ? h.fail : 0, lastOkAt: h ? h.lastOkAt : 0, lastErrAt: h ? h.lastErrAt : 0, lastErr: h ? h.lastErr : '', addedAt: k.addedAt || 0, addedBy: k.addedBy || '' };
  });
}
function find(db, id) { return allKeys(db).find(k => k.id === id) || null; }
/** Validates a pasted key; returns { ok, key } or { ok:false, code, message }. */
function check(db, raw) {
  const key = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!key) return { ok: false, code: 'bad_request', message: 'الصق المفتاح أولاً' };
  if (!validFormat(key)) return { ok: false, code: 'bad_key', message: 'صيغة المفتاح غير صحيحة (يجب ألا يحتوي مسافات، وأن يكون بين 20 و256 حرفاً)' };
  if (allKeys(db).some(k => k.key === key)) return { ok: false, code: 'duplicate', message: 'هذا المفتاح مضاف مسبقاً' };
  return { ok: true, key };
}
function add(db, key, label, by) {
  const a = readStore(db), id = 'k' + crypto.randomBytes(4).toString('hex');
  a.push({ id, label: String(label || '').trim().slice(0, 60) || ('مفتاح ' + (envKeys().length + a.length + 1)), enc: encrypt(db, key), enabled: true, addedAt: Date.now(), addedBy: by || '' });
  writeStore(db, a); return id;
}
function remove(db, id) { const a = readStore(db), n = a.filter(r => r.id !== id); if (n.length === a.length) return false; writeStore(db, n); return true; }
function setEnabled(db, id, on) { const a = readStore(db), r = a.find(x => x.id === id); if (!r) return false; r.enabled = !!on; writeStore(db, a); return true; }

module.exports = { candidates, report, classify, hasKeys, view, find, check, add, remove, setEnabled, mask, fp, envKeys, allKeys };
