'use strict';
const crypto = require('crypto');

const N = 16384;
function hashPassword(pw, saltB64) {
  const salt = saltB64 ? Buffer.from(saltB64, 'base64') : crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 32, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [alg, n, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const h = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), 32, { N: Number(n), r: 8, p: 1 });
    const want = Buffer.from(hash, 'base64');
    return h.length === want.length && crypto.timingSafeEqual(h, want);
  } catch (_) { return false; }
}
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const SESSION_MS = 12 * 3600 * 1000;

function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex'), now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(now);
  db.prepare('INSERT INTO sessions(token_hash,user_id,created,expires) VALUES(?,?,?,?)').run(sha(token), userId, now, now + SESSION_MS);
  return token;
}
function destroySession(db, token) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token)); }

/** Returns the authenticated user row (with facility name) or null. */
function authenticate(db, req) {
  const m = /^Bearer\s+([a-f0-9]{64})$/i.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const row = db.prepare(`SELECT u.id, u.facility_id, u.email, u.role_id, u.name, u.unit, u.employee_no, u.specialty, u.dept,
      u.active, u.deleted, f.name AS facility_name, f.deleted AS fac_deleted, f.status AS fac_status, s.expires, s.token_hash
    FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN facilities f ON f.id = u.facility_id WHERE s.token_hash = ?`).get(sha(m[1]));
    if (!row || row.expires < Date.now() || !row.active || row.deleted || row.fac_deleted || row.fac_status === 'موقوفة') return null;
  row.token = m[1];
  return row;
}

// brute-force protection: 8 failed attempts / 15 min per ip+email
const fails = new Map();
function loginBlocked(key) { const f = fails.get(key); return !!(f && f.n >= 8 && Date.now() - f.t < 15 * 60000); }
function loginFailed(key) { const f = fails.get(key); if (!f || Date.now() - f.t > 15 * 60000) fails.set(key, { n: 1, t: Date.now() }); else f.n++; }
function loginOk(key) { fails.delete(key); }

module.exports = { hashPassword, verifyPassword, createSession, destroySession, authenticate, loginBlocked, loginFailed, loginOk };
