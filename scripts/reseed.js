'use strict';
// Rebuilds the database from scratch with fresh synthetic demo data:  npm run reseed
const fs = require('fs');
const path = require('path');
const { openDb } = require('../lib/db');
const { seedAll } = require('../lib/seed');
const file = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'hakeem.db');
['', '-wal', '-shm'].forEach(s => { try { fs.unlinkSync(file + s); } catch (_) {} });
const db = openDb(file);
const t0 = Date.now();
seedAll(db, { log: console.log, csvPath: path.join(path.dirname(file), 'accounts.csv') });
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${file}`);
