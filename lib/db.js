'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS facilities(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, license_no TEXT UNIQUE, status TEXT DEFAULT 'نشطة',
  reg_date TEXT, country TEXT, region TEXT, city TEXT, address TEXT, phone TEXT, email TEXT,
  manager_name TEXT, manager_title TEXT, manager_phone TEXT, manager_email TEXT,
  lat REAL, lng REAL, daily_capacity INTEGER DEFAULT 80, deleted INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, facility_id TEXT REFERENCES facilities(id),
  email TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, role_id TEXT NOT NULL, name TEXT NOT NULL,
  unit TEXT, employee_no TEXT, specialty TEXT, dept TEXT, permissions TEXT,
  active INTEGER DEFAULT 1, deleted INTEGER DEFAULT 0, created_at INTEGER);
CREATE INDEX IF NOT EXISTS users_fac ON users(facility_id, role_id);
CREATE TABLE IF NOT EXISTS departments(
  uid TEXT PRIMARY KEY, facility_id TEXT NOT NULL REFERENCES facilities(id), id TEXT NOT NULL,
  name TEXT, head TEXT, beds INTEGER, status TEXT DEFAULT 'نشط');
CREATE INDEX IF NOT EXISTS dep_fac ON departments(facility_id);
CREATE TABLE IF NOT EXISTS patients(
  id TEXT PRIMARY KEY, facility_id TEXT NOT NULL REFERENCES facilities(id), file_no TEXT, national_id TEXT UNIQUE,
  name TEXT, assigned_doctor TEXT, rev INTEGER DEFAULT 1, updated_at INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pat_fac ON patients(facility_id, assigned_doctor);
CREATE INDEX IF NOT EXISTS pat_name ON patients(name);
CREATE TABLE IF NOT EXISTS patient_links(
  patient_id TEXT NOT NULL REFERENCES patients(id), facility_id TEXT NOT NULL REFERENCES facilities(id),
  assigned_doctor TEXT, linked_at INTEGER, PRIMARY KEY(patient_id, facility_id));
CREATE INDEX IF NOT EXISTS link_fac ON patient_links(facility_id, assigned_doctor);
CREATE TABLE IF NOT EXISTS visits(
  patient_id TEXT NOT NULL, visit_id TEXT NOT NULL, facility_id TEXT NOT NULL, date TEXT, doctor TEXT,
  diagnosis TEXT, syndrome TEXT, PRIMARY KEY(patient_id, visit_id));
CREATE INDEX IF NOT EXISTS vis_fac_date ON visits(facility_id, date);
CREATE INDEX IF NOT EXISTS vis_syn_date ON visits(syndrome, date);
CREATE TABLE IF NOT EXISTS conditions(
  patient_id TEXT NOT NULL, facility_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(patient_id, name));
CREATE INDEX IF NOT EXISTS cond_fac ON conditions(facility_id, name);
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, facility_id TEXT NOT NULL, from_email TEXT NOT NULL, to_email TEXT NOT NULL,
  kind TEXT, ts INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS msg_to ON messages(to_email, ts);
CREATE INDEX IF NOT EXISTS msg_from ON messages(from_email, ts);
CREATE TABLE IF NOT EXISTS audit_logs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, facility_id TEXT, ts INTEGER NOT NULL, ts_text TEXT, actor TEXT,
  actor_email TEXT, role TEXT, role_id TEXT, action TEXT, target TEXT, old_val TEXT, new_val TEXT);
CREATE INDEX IF NOT EXISTS aud_fac ON audit_logs(facility_id, ts);
CREATE INDEX IF NOT EXISTS aud_mail ON audit_logs(actor_email, ts);
CREATE TABLE IF NOT EXISTS access_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_email TEXT, name TEXT, role TEXT,
  facility_id TEXT, patient_id TEXT, kind TEXT);
CREATE INDEX IF NOT EXISTS acc_ts ON access_log(ts);
CREATE TABLE IF NOT EXISTS emergency_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, user_email TEXT, user_name TEXT, facility_id TEXT,
  facility_name TEXT, patient_id TEXT, patient_name TEXT, date_text TEXT, time_text TEXT, reason TEXT, device TEXT);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, facility_id TEXT, type TEXT NOT NULL, user_email TEXT);
CREATE INDEX IF NOT EXISTS ev_type ON events(type, ts);
CREATE TABLE IF NOT EXISTS alert_status(key TEXT PRIMARY KEY, status TEXT, by_email TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.dataDir = file === ':memory:' ? null : path.dirname(path.resolve(file)); // where the AI-key encryption secret is kept
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA);
  return db;
}
function tx(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}
const nz = v => (v === undefined ? null : v);
function getSetting(db, k, def) { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : def; }
function setSetting(db, k, v) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); }

module.exports = { openDb, tx, nz, getSetting, setSetting };
