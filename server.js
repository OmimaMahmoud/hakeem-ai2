'use strict';
/**
 * Hakeem — Node server: static page + REST API (SQLite database) + AI proxy.
 *   node server.js            (needs Node >= 22.13; data stored in ./data/hakeem.db or $DB_PATH)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// Load a local .env file (GEMINI_API_KEY, PORT, DB_PATH, ...) so `node server.js` / `npm start` work without extra flags.
// Variables that are already set in the real environment always win.
const ENV_LOADED = [];
[path.join(__dirname, '.env'), path.join(process.cwd(), '.env')].forEach(f => {
  if (ENV_LOADED.includes(f) || !fs.existsSync(f)) return;
  try { process.loadEnvFile(f); ENV_LOADED.push(f); } catch (e) { console.error('[env] could not read', f, '-', e.message); }
});

const { openDb } = require('./lib/db');
const { seedAll, topUp } = require('./lib/seed');
const auth = require('./lib/auth');
const routes = require('./lib/routes');
const ai = require('./api/ai');
const aikeys = require('./lib/aikeys');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DB_FILE = path.resolve(process.env.DB_PATH || path.join(__dirname, 'data', 'hakeem.db'));
const INDEX = path.join(__dirname, 'index.html');

function createApp(db) {
  const ctx = { db };
  return http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (url === '/api/health') {
      const n = t => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
      res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
      return res.end(JSON.stringify({ ok: true, aiConfigured: aikeys.hasKeys(db), facilities: n('facilities'), patients: n('patients') }));
    }
    if (url === '/api/ai') { // only signed-in users may use the AI (protects the API key)
      if (req.method === 'POST' && !auth.authenticate(db, req)) { res.statusCode = 401; res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify({ error: 'unauthorized', message: 'يلزم تسجيل الدخول' })); }
      return ai(req, res, ctx);
    }
    if (url.startsWith('/api/')) return routes.handle(req, res, ctx);
    if ((url === '/' || url === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      return fs.readFile(INDEX, (err, data) => {
        if (err) { res.statusCode = 500; return res.end('index.html not found'); }
        res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache');
        res.end(req.method === 'HEAD' ? undefined : data);
      });
    }
    res.statusCode = 404; res.end('Not found');
  });
}
function initDb(file, log) {
  const db = openDb(file);
  if (!db.prepare('SELECT COUNT(*) c FROM facilities').get().c) {
    log('Empty database: seeding 20 facilities with synthetic demo data…');
    seedAll(db, { log: () => {}, csvPath: path.join(path.dirname(file), 'accounts.csv') });
  } else if (process.env.DEMO_TOPUP !== '0') topUp(db, log);
  
try { require('./lib/shared-demo').ensureSharedDemo(db, path.dirname(file), log); } catch (e) { if (log) log('shared-demo error: ' + e.message); }
  return db;
}
if (require.main === module) {
  const db = initDb(DB_FILE, console.log);
  createApp(db).listen(PORT, () => {
    const ks = aikeys.allKeys(db).filter(k => k.enabled && k.key), env = ks.filter(k => k.source === 'env').length;
    if (ENV_LOADED.length) console.log('Loaded environment file:', ENV_LOADED.join(', '));
    console.log(`Hakeem on :${PORT} — DB ${DB_FILE} — AI ${ks.length ? ks.length + ' key(s) (' + env + ' from environment, ' + (ks.length - env) + ' from the admin screen)' : 'NOT configured: set GEMINI_API_KEY in .env, or add keys from the Ministry account'}`);
  });
  const closeDb = () => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch (_) {} process.exit(0); };
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(s => process.on(s, closeDb));
}
module.exports = { createApp, initDb };
