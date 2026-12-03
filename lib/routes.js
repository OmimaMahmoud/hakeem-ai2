'use strict';
const { tx, nz, getSetting } = require('./db');
const auth = require('./auth');
const V = require('./views');
const { roleIdFromSpecialty, specLabel } = require('./classify');
const { commandCenter, governance, todayIso } = require('./analytics');
const aikeys = require('./aikeys');
const aiApi = require('../api/ai');

const TITLE = { doctor: 'الطبيب', lab: 'المختبر', pharmacist: 'الصيدلي', reception: 'موظف الاستقبال', hospital_manager: 'إدارة المنشأة', moh_admin: 'وزارة الصحة العامة والسكان', emergency: 'حالة الطوارئ' };
const MOH_LABEL = 'وزارة الصحة العامة والسكان';
const OFF = 3 * 3600e3;
const fmtDate = ts => new Date(ts).toLocaleDateString('ar-YE', { timeZone: 'Asia/Aden' });
const fmtTime = ts => new Date(ts).toLocaleTimeString('ar-YE', { timeZone: 'Asia/Aden', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const stamp = ts => fmtDate(ts) + ' - ' + fmtTime(ts);
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const arr = v => (Array.isArray(v) ? v : []);
const E = (code, message, status) => Object.assign(new Error(message || code), { code, status: status || 400 });
const DUMMY = auth.hashPassword('x');

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
function readJson(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, dead = false; const chunks = [];
    req.on('data', c => { if (dead) return; size += c.length; if (size > limit) { dead = true; reject(E('too_large', 'الطلب كبير جداً', 413)); return; } chunks.push(c); });
    req.on('end', () => { if (dead) return; try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { reject(E('bad_request', 'JSON غير صالح')); } });
    req.on('error', () => reject(E('bad_request', 'تعذرت قراءة الطلب')));
  });
}
const ip = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';

// ---------------------------------------------------------------- shaping
const userOut = s => ({ name: s.name, email: s.email, facility: s.role_id === 'moh_admin' ? MOH_LABEL : s.facility_name, facilityId: s.facility_id, unit: s.unit || '', roleId: s.role_id });
function facOut(db, f) {
  const c = x => db.prepare(x).get(f.id).c;
  return {
    id: f.id, name: f.name, type: f.type, licenseNo: f.license_no, status: f.status, regDate: f.reg_date, country: f.country, region: f.region, city: f.city, address: f.address, phone: f.phone, email: f.email,
    managerName: f.manager_name, managerTitle: f.manager_title, managerPhone: f.manager_phone, managerEmail: f.manager_email,
    stats: {
      departments: c('SELECT COUNT(*) c FROM departments WHERE facility_id=?'),
      staff: c("SELECT COUNT(*) c FROM users WHERE facility_id=? AND deleted=0 AND role_id NOT IN ('hospital_manager','moh_admin')"),
      doctors: c("SELECT COUNT(*) c FROM users WHERE facility_id=? AND deleted=0 AND role_id='doctor'"),
      patients: c('SELECT COUNT(*) c FROM patients WHERE facility_id=?'), visits: c('SELECT COUNT(*) c FROM visits WHERE facility_id=?')
    }
  };
}
const staffOut = (u, facName) => ({ id: u.employee_no, name: u.name, specialty: u.specialty, dept: u.dept, facility: facName, email: u.email, active: !!u.active, permissions: u.permissions || '', created: true });
const dirOut = (u, facName) => ({ email: u.email, name: u.name, roleId: u.role_id, facility: u.unit || facName });
const depOut = d => ({ id: d.id, name: d.name, head: d.head, bedsOrRooms: d.beds, status: d.status });
const msgOut = row => { const m = JSON.parse(row.data); m.id = row.id; return m; };

function visiblePatientRows(db, s) {
  const r = s.role_id;
  if (!['doctor', 'reception', 'hospital_manager', 'lab', 'pharmacist'].includes(r)) return [];
  // the facility's own patients + patients linked to it through the unified record
  const rows = db.prepare(`SELECT p.id, p.rev, p.data, p.facility_id home, p.assigned_doctor ad, p.name FROM patients p WHERE p.facility_id=?
    UNION ALL SELECT p.id, p.rev, p.data, p.facility_id, l.assigned_doctor, p.name FROM patient_links l JOIN patients p ON p.id=l.patient_id WHERE l.facility_id=?`).all(s.facility_id, s.facility_id);
  return (r === 'doctor' ? rows.filter(x => x.ad === s.email) : rows).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar'));
}
function patientsFor(db, s, revs) {
  const rows = visiblePatientRows(db, s), out = [], seen = new Set();
  rows.forEach(x => {
    seen.add(x.id);
    if (!revs || revs[x.id] !== x.rev) {
      const full = JSON.parse(x.data); if (x.home !== s.facility_id) full.assignedDoctorEmail = x.ad || '';
      const d = V.ownView(s.role_id, full, { fid: s.facility_id, home: x.home }); d.rev = x.rev; out.push(d);
    }
  });
  return { patients: out, removed: revs ? Object.keys(revs).filter(id => !seen.has(id)) : [] };
}
const myMessages = (db, s) => db.prepare('SELECT id, data FROM messages WHERE to_email=? OR from_email=? ORDER BY ts DESC LIMIT 300').all(s.email, s.email).map(msgOut);
function facilityPack(db, s) {
  if (!s.facility_id || s.role_id === 'moh_admin') return { directory: [], staff: [], departments: [] };
  const us = db.prepare("SELECT * FROM users WHERE facility_id=? AND deleted=0 AND active=1 AND role_id<>'moh_admin' ORDER BY id").all(s.facility_id);
  const all = db.prepare("SELECT * FROM users WHERE facility_id=? AND deleted=0 AND role_id IN ('doctor','lab','pharmacist','reception') ORDER BY id").all(s.facility_id);
  return {
    directory: us.map(u => dirOut(u, s.facility_name)),
    staff: all.map(u => staffOut(u, s.facility_name)),
    departments: db.prepare('SELECT * FROM departments WHERE facility_id=? ORDER BY rowid').all(s.facility_id).map(depOut)
  };
}
function auditFor(db, s) {
  const base = 'SELECT a.*, f.name fname FROM audit_logs a LEFT JOIN facilities f ON f.id=a.facility_id';
  const rows = s.role_id === 'moh_admin' ? db.prepare(base + ' ORDER BY a.ts DESC LIMIT 500').all()
    : s.role_id === 'hospital_manager' ? db.prepare(base + ' WHERE a.facility_id=? ORDER BY a.ts DESC LIMIT 500').all(s.facility_id)
      : db.prepare(base + ' WHERE a.actor_email=? ORDER BY a.ts DESC LIMIT 200').all(s.email);
  return rows.map(a => ({ id: 'AUD-' + a.id, timestamp: a.ts_text, actor: a.actor, role: a.role, roleId: a.role_id, email: a.actor_email, facility: a.fname || MOH_LABEL, action: a.action, target: a.target, oldVal: a.old_val, newVal: a.new_val, _s: true }));
}
function emergencyLogsFor(db, s) {
  const q = s.role_id === 'moh_admin' ? db.prepare('SELECT * FROM emergency_log ORDER BY ts DESC LIMIT 300').all()
    : s.role_id === 'hospital_manager' ? db.prepare('SELECT * FROM emergency_log WHERE facility_id=? ORDER BY ts DESC LIMIT 100').all(s.facility_id) : [];
  return q.map(e => ({ id: 'EMG-' + e.id, userName: e.user_name, role: 'حالة الطوارئ', facility: e.facility_name, patientName: e.patient_name, date: e.date_text, time: e.time_text, reason: e.reason, deviceInfo: e.device }));
}

function bootstrap(db, s) {
  const out = { user: userOut(s), roleId: s.role_id, today: todayIso() };
  Object.assign(out, facilityPack(db, s));
  out.facilities = s.role_id === 'moh_admin' ? db.prepare('SELECT * FROM facilities WHERE deleted=0 ORDER BY CAST(SUBSTR(id,5) AS INTEGER) DESC').all().map(f => facOut(db, f))
    : s.facility_id ? [facOut(db, db.prepare('SELECT * FROM facilities WHERE id=?').get(s.facility_id))] : [];
  const p = patientsFor(db, s, null); out.patients = p.patients;
  out.messages = myMessages(db, s);
  out.auditLogs = auditFor(db, s);
  out.emergencyAccessLogs = emergencyLogsFor(db, s);
  return out;
}

// ---------------------------------------------------------------- sync (client -> server)
function item(db, errors, kind, id, fn) {
  db.exec('SAVEPOINT sp');
  try { const r = fn(); db.exec('RELEASE sp'); return r; }
  catch (e) { try { db.exec('ROLLBACK TO sp; RELEASE sp'); } catch (_) {} errors.push({ kind, id, error: e.code || 'error', message: e.code ? e.message : 'تعذر الحفظ' }); return null; }
}
const num = x => String(x || '').replace(/\D/g, '');
const CLINICAL = ['doctor', 'reception', 'hospital_manager', 'lab', 'pharmacist'];
function validDoctor(db, fid, email) {
  const e = String(email || '').toLowerCase();
  return e && db.prepare("SELECT 1 FROM users WHERE email=? AND facility_id=? AND role_id='doctor' AND active=1 AND deleted=0").get(e, fid) ? e : '';
}
function relationOf(db, s, ex) {
  if (ex.facility_id === s.facility_id) return { type: 'home', ad: ex.assigned_doctor };
  const l = db.prepare('SELECT assigned_doctor FROM patient_links WHERE patient_id=? AND facility_id=?').get(ex.id, s.facility_id);
  return l ? { type: 'linked', ad: l.assigned_doctor } : { type: 'cross' };
}
function setLink(db, pid, fid, ad) {
  db.prepare('INSERT INTO patient_links(patient_id,facility_id,assigned_doctor,linked_at) VALUES(?,?,?,?) ON CONFLICT(patient_id,facility_id) DO UPDATE SET assigned_doctor=COALESCE(excluded.assigned_doctor, patient_links.assigned_doctor)')
    .run(pid, fid, ad || null, Date.now());
}
function auditRow(db, facilityId, s, action, target, oldVal, newVal) {
  const ts = Date.now();
  db.prepare('INSERT INTO audit_logs(facility_id,ts,ts_text,actor,actor_email,role,role_id,action,target,old_val,new_val) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(nz(facilityId), ts, stamp(ts), s.name, s.email, TITLE[s.role_id], s.role_id, action, target, oldVal, newVal);
}
function docForUser(db, s, id) {
  const row = db.prepare('SELECT * FROM patients WHERE id=?').get(id), rel = relationOf(db, s, row), full = JSON.parse(row.data);
  if (rel.type === 'linked') full.assignedDoctorEmail = rel.ad || '';
  const d = V.ownView(s.role_id, full, { fid: s.facility_id, home: row.facility_id }); d.rev = row.rev; return d;
}
function syncPatient(db, s, doc, out) {
  const role = s.role_id;
  if (!doc || typeof doc.id !== 'string' || !/^[\w-]{1,40}$/.test(doc.id)) throw E('bad_id', 'معرّف مريض غير صالح');
  if (!CLINICAL.includes(role)) throw E('forbidden', 'غير مصرح', 403);
  let ex = db.prepare('SELECT * FROM patients WHERE id=?').get(doc.id), registering = false;
  if (!ex) {
    if (!['doctor', 'reception', 'hospital_manager'].includes(role)) throw E('forbidden', 'غير مصرح', 403);
    const nid = num(doc.nationalId), dup = nid ? db.prepare('SELECT * FROM patients WHERE national_id=?').get(nid) : null;
    if (!dup) { // genuinely new person: create the national record owned by this facility
      const merged = V.mergeDoc(role, null, doc, { fid: s.facility_id, fname: s.facility_name, home: s.facility_id, isHome: true });
      merged.id = doc.id; merged.facilityName = s.facility_name;
      merged.assignedDoctorEmail = validDoctor(db, s.facility_id, merged.assignedDoctorEmail) || (role === 'doctor' ? s.email : '');
      if (!String(merged.name || '').trim()) throw E('bad_name', 'اسم المريض مطلوب');
      if (!V.validBlood(merged.bloodType)) throw E('blood_required', 'فصيلة الدم مطلوبة (A+ ‏A- ‏B+ ‏B- ‏AB+ ‏AB- ‏O+ ‏O-) ولا يُسمح بإضافة مريض بدونها');
      V.savePatient(db, s.facility_id, merged);
      return { id: doc.id, rev: db.prepare('SELECT rev FROM patients WHERE id=?').get(doc.id).rev };
    }
    ex = dup; registering = true; // same national ID: link to the existing record instead of creating a duplicate
  }
  const rel = relationOf(db, s, ex), existing = JSON.parse(ex.data);
  const ctx = { fid: s.facility_id, fname: s.facility_name, home: ex.facility_id, isHome: rel.type === 'home' && !registering };
  if (registering) {
    const ad = validDoctor(db, s.facility_id, doc.assignedDoctorEmail) || (role === 'doctor' ? s.email : '');
    if (rel.type !== 'home') setLink(db, ex.id, s.facility_id, ad);
    auditRow(db, s.facility_id, s, '🔗 ربط مريض بسجله الموحد القائم (دون إنشاء سجل مكرر)', `${existing.name} (${existing.fileNo})`, '-', rel.type === 'home' ? 'سجل قائم في نفس المنشأة' : 'مسجّل في: ' + (existing.facilityName || ''));
  } else if (rel.type === 'cross') {
    if (!['doctor', 'lab', 'pharmacist'].includes(role)) throw E('forbidden', 'غير مصرح', 403);
    if (!db.prepare("SELECT 1 FROM access_log WHERE user_email=? AND patient_id=? AND kind='cross' AND ts>?").get(s.email, ex.id, Date.now() - 12 * 3600e3)) throw E('open_first', 'افتح سجل المريض بالرقم الوطني أولاً قبل إضافة بيانات منشأتك', 403);
    setLink(db, ex.id, s.facility_id, role === 'doctor' ? s.email : '');
    auditRow(db, s.facility_id, s, '✍️ إضافة بيانات إلى سجل مريض من منشأة أخرى', `${existing.name} (${existing.fileNo})`, '-', 'بيانات منشأة: ' + s.facility_name);
    auditRow(db, ex.facility_id, s, '✍️ أضافت منشأة أخرى بيانات إلى سجل مريض لديكم', `${existing.name} (${existing.fileNo})`, '-', 'المنشأة: ' + s.facility_name);
  } else if (role === 'doctor' && rel.ad !== s.email) throw E('forbidden', 'المريض غير مُسند إليك', 403);
  const merged = V.mergeDoc(role, existing, doc, ctx);
  if (!merged) throw E('forbidden', 'غير مصرح', 403);
  merged.id = ex.id; merged.facilityName = existing.facilityName;
  if (rel.type === 'home' && !registering) {
    const ae = validDoctor(db, s.facility_id, merged.assignedDoctorEmail);
    merged.assignedDoctorEmail = ae || (existing.assignedDoctorEmail || '');
    const nid = num(merged.nationalId);
    if (nid && db.prepare('SELECT 1 FROM patients WHERE national_id=? AND id<>?').get(nid, ex.id)) throw E('national_id_exists', 'رقم الهوية مسجل مسبقاً في النظام');
  } else {
    merged.assignedDoctorEmail = existing.assignedDoctorEmail || '';
    const ad = validDoctor(db, s.facility_id, doc.assignedDoctorEmail); if (ad && !registering) setLink(db, ex.id, s.facility_id, ad);
  }
  V.savePatient(db, ex.facility_id, merged);
  if (registering) { out.linked.push({ tempId: doc.id, patient: docForUser(db, s, ex.id) }); return null; }
  return { id: ex.id, rev: db.prepare('SELECT rev FROM patients WHERE id=?').get(ex.id).rev };
}
function syncMessage(db, s, m) {
  if (!m || typeof m.id !== 'string' || !/^[\w.-]{1,80}$/.test(m.id)) throw E('bad_id', 'معرّف رسالة غير صالح');
  const ex = db.prepare('SELECT * FROM messages WHERE id=?').get(m.id);
  if (ex) {
    if (ex.from_email !== s.email && ex.to_email !== s.email) throw E('forbidden', 'غير مصرح', 403);
    const cur = JSON.parse(ex.data);
    if (typeof m.read === 'boolean') cur.read = m.read;
    if (m.answered === true && ex.to_email === s.email) cur.answered = true;
    db.prepare('UPDATE messages SET data=? WHERE id=?').run(JSON.stringify(cur), m.id); return;
  }
  const to = String(m.to || '').toLowerCase(), kind = str(m.kind || 'text', 30);
  const rc = db.prepare('SELECT * FROM users WHERE email=? AND active=1 AND deleted=0').get(to);
  if (!rc) throw E('bad_recipient', 'المستلم غير موجود');
  if (rc.facility_id !== s.facility_id && !(kind === 'referral' && rc.role_id === 'hospital_manager')) throw E('forbidden', 'لا يمكن مراسلة مستخدم من منشأة أخرى', 403);
  let payload = m.payload && typeof m.payload === 'object' ? m.payload : {};
  if (JSON.stringify(payload).length > 8000) payload = {};
  const ts = Date.now();
  const data = { id: m.id, date: stamp(ts), read: false, fromEmail: s.email, fromName: s.name, fromRole: TITLE[s.role_id] || '', to, kind, subject: str(m.subject, 200), body: str(m.body, 4000), payload };
  db.prepare('INSERT INTO messages(id,facility_id,from_email,to_email,kind,ts,data) VALUES(?,?,?,?,?,?,?)').run(m.id, nz(s.facility_id) || 'MOH', s.email, to, kind, ts, JSON.stringify(data));
}
function syncStaff(db, s, st) {
  if (s.role_id !== 'hospital_manager') throw E('forbidden', 'غير مصرح', 403);
  const u = db.prepare("SELECT * FROM users WHERE facility_id=? AND employee_no=? AND deleted=0 AND role_id IN ('doctor','lab','pharmacist','reception')").get(s.facility_id, String(st.id));
  if (!u) throw E('not_found', 'الموظف غير موجود', 404);
  const email = String(st.email || u.email).trim().toLowerCase();
  if (email !== u.email && db.prepare('SELECT 1 FROM users WHERE email=? AND id<>?').get(email, u.id)) throw E('email_exists', 'هذا البريد مسجل مسبقاً');
  const spec = str(st.specialty || u.specialty, 80); let role = roleIdFromSpecialty(spec); if (role === 'hospital_manager') role = u.role_id;
  db.prepare('UPDATE users SET name=?, email=?, specialty=?, dept=?, permissions=?, active=?, role_id=? WHERE id=?')
    .run(str(st.name || u.name, 120), email, spec, str(st.dept || u.dept, 120), str(st.permissions, 200), st.active === false ? 0 : 1, role, u.id);
  if (st.active === false) db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
}
function sync(db, s, b) {
  const result = { patients: [], linked: [], errors: [] }, er = result.errors, role = s.role_id;
  tx(db, () => {
    arr(b.patients).slice(0, 300).forEach(d => { const r = item(db, er, 'patient', d && d.id, () => syncPatient(db, s, d, result)); if (r) result.patients.push(r); });
    arr(b.messages).slice(0, 200).forEach(m => item(db, er, 'message', m && m.id, () => syncMessage(db, s, m)));
    arr(b.staff).slice(0, 200).forEach(x => item(db, er, 'staff', x && x.id, () => syncStaff(db, s, x)));
    arr(b.staffDeleted).slice(0, 100).forEach(id => item(db, er, 'staff', id, () => {
      if (role !== 'hospital_manager') throw E('forbidden', 'غير مصرح', 403);
      const u = db.prepare("SELECT id, email FROM users WHERE facility_id=? AND employee_no=? AND role_id IN ('doctor','lab','pharmacist','reception') AND deleted=0").get(s.facility_id, String(id));
      if (u) { db.prepare('UPDATE users SET deleted=1, active=0, email=? WHERE id=?').run(u.email + '#deleted' + Date.now(), u.id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); }
    }));
    if (role === 'hospital_manager') {
      arr(b.departments).slice(0, 100).forEach(d => item(db, er, 'department', d && d.id, () => {
        if (!d || !/^[\w-]{1,30}$/.test(String(d.id))) throw E('bad_id', 'معرّف قسم غير صالح');
        db.prepare('INSERT INTO departments(uid,facility_id,id,name,head,beds,status) VALUES(?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET name=excluded.name, head=excluded.head, beds=excluded.beds, status=excluded.status')
          .run(s.facility_id + ':' + d.id, s.facility_id, String(d.id), str(d.name, 120), str(d.head, 120), parseInt(d.bedsOrRooms, 10) || 0, str(d.status || 'نشط', 20));
      }));
      arr(b.departmentsDeleted).slice(0, 50).forEach(id => db.prepare('DELETE FROM departments WHERE uid=?').run(s.facility_id + ':' + String(id)));
    }
    const ia = db.prepare('INSERT INTO audit_logs(facility_id,ts,ts_text,actor,actor_email,role,role_id,action,target,old_val,new_val) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    arr(b.audit).slice(0, 100).forEach(a => { if (a && a.action) ia.run(nz(s.facility_id), Date.now(), str(a.timestamp, 60) || stamp(Date.now()), s.name, s.email, TITLE[s.role_id], s.role_id, str(a.action, 200), str(a.target, 300), str(a.oldVal, 300), str(a.newVal, 300)); });
    const ic = db.prepare('INSERT INTO access_log(ts,user_email,name,role,facility_id,patient_id,kind) VALUES(?,?,?,?,?,?,?)');
    arr(b.access).slice(0, 100).forEach(a => {
      if (!a || !a.pid || a.kind === 'emergency') return;
      if (db.prepare('SELECT 1 FROM patients WHERE id=? AND facility_id=?').get(String(a.pid), s.facility_id)) ic.run(Date.now(), s.email, s.name, TITLE[s.role_id], s.facility_id, String(a.pid), str(a.kind || 'view', 20));
    });
    const ie = db.prepare('INSERT INTO events(ts,facility_id,type,user_email) VALUES(?,?,?,?)');
    Object.keys(b.stats || {}).forEach(k => {
      if (!['errorsPrevented', 'duplicatesAvoided', 'overrides', 'referrals', 'voiceNotes'].includes(k)) return;
      const n = Math.min(50, Math.max(0, parseInt(b.stats[k], 10) || 0)); for (let i = 0; i < n; i++) ie.run(Date.now(), nz(s.facility_id), k, s.email);
    });
  });
  return result;
}

// ---------------------------------------------------------------- handlers
const H = {};
H['POST /api/login'] = async (req, res, ctx) => {
  const b = await readJson(req, 10000), email = String(b.email || '').trim().toLowerCase(), key = ip(req) + '|' + email;
  if (auth.loginBlocked(key)) return send(res, 429, { error: 'too_many', message: 'محاولات كثيرة، حاول بعد 15 دقيقة' });
  const u = ctx.db.prepare('SELECT u.*, f.name facility_name, f.deleted fdel, f.status fstatus FROM users u LEFT JOIN facilities f ON f.id=u.facility_id WHERE u.email=? AND u.deleted=0').get(email);
  const ok = auth.verifyPassword(String(b.password || ''), u ? u.pass_hash : DUMMY);
  if (!u || !ok || u.role_id !== String(b.roleId || '')) { auth.loginFailed(key); return send(res, 401, { error: 'bad_credentials', message: 'البريد الإلكتروني أو كلمة السر غير صحيحة' }); }
  if (u.fstatus === 'موقوفة') return send(res, 403, { error: 'facility_suspended', message: 'تم إيقاف هذه المنشأة، تواصل مع وزارة الصحة' }); 
  if (!u.active || u.fdel) return send(res, 403, { error: 'inactive', message: 'هذا الحساب غير مفعّل' });
  auth.loginOk(key);
  send(res, 200, { token: auth.createSession(ctx.db, u.id), user: userOut(u) });
};
H['POST /api/logout'] = (req, res, ctx, s) => { auth.destroySession(ctx.db, s.token); send(res, 200, { ok: true }); };
H['GET /api/me'] = (req, res, ctx, s) => send(res, 200, { user: userOut(s), roleId: s.role_id });
H['GET /api/bootstrap'] = (req, res, ctx, s) => send(res, 200, bootstrap(ctx.db, s));
H['POST /api/pull'] = async (req, res, ctx, s) => {
  const b = await readJson(req, 200000), p = patientsFor(ctx.db, s, b.revs || {});
  send(res, 200, Object.assign({ messages: myMessages(ctx.db, s) }, p, facilityPack(ctx.db, s)));
};
H['POST /api/sync'] = async (req, res, ctx, s) => send(res, 200, sync(ctx.db, s, await readJson(req)));

H['POST /api/users'] = async (req, res, ctx, s) => {
  if (s.role_id !== 'hospital_manager') throw E('forbidden', 'غير مصرح', 403);
  const b = await readJson(req, 20000), email = String(b.email || '').trim().toLowerCase();
  const name = str(b.name, 120).trim(), pass = String(b.password || '');
  if (!name || !email || pass.length < 6) throw E('bad_request', 'الاسم والبريد وكلمة سر (6 أحرف على الأقل) مطلوبة');
  if (ctx.db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw E('email_exists', 'هذا البريد مسجل مسبقاً');
  let role = ['lab', 'pharmacist', 'reception'].includes(b.roleId) ? b.roleId : roleIdFromSpecialty(str(b.specialty, 80));
  if (role === 'hospital_manager') role = 'doctor';
  const spec = str(b.specialty, 80) || { lab: 'مختبر', pharmacist: 'صيدلية', reception: 'استقبال' }[role] || 'طبيب';
  const empNo = str(b.employeeNo, 40).trim() || 'EMP-' + Date.now().toString(36).toUpperCase();
  if (ctx.db.prepare('SELECT 1 FROM users WHERE facility_id=? AND employee_no=?').get(s.facility_id, empNo)) throw E('emp_exists', 'الرقم الوظيفي مستخدم مسبقاً');
  const dept = str(b.dept, 120) || (ctx.db.prepare('SELECT name FROM departments WHERE facility_id=? ORDER BY rowid LIMIT 1').get(s.facility_id) || {}).name || '';
  const perms = `صلاحيات ${spec} ضمن RBAC المعتمد للمنشأة`;
  ctx.db.prepare('INSERT INTO users(facility_id,email,pass_hash,role_id,name,unit,employee_no,specialty,dept,permissions,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?)')
    .run(s.facility_id, email, auth.hashPassword(pass), role, name, nz(b.unit ? str(b.unit, 120) : null), empNo, spec, dept, perms, Date.now());
  const u = ctx.db.prepare('SELECT * FROM users WHERE email=?').get(email);
  send(res, 200, { staff: staffOut(u, s.facility_name), directory: dirOut(u, s.facility_name) });
};

const FAC_FIELDS = { name: 'name', type: 'type', licenseNo: 'license_no', city: 'city', address: 'address', phone: 'phone', email: 'email', managerName: 'manager_name', managerTitle: 'manager_title', managerPhone: 'manager_phone', managerEmail: 'manager_email', region: 'region', country: 'country' };
H['POST /api/facilities'] = async (req, res, ctx, s) => {
  if (s.role_id !== 'moh_admin') throw E('forbidden', 'غير مصرح', 403);
  const db = ctx.db, b = await readJson(req, 50000), f = b.facility || {}, a = b.account || {};
  const email = String(a.email || '').trim().toLowerCase(), pass = String(a.password || '');
  if (!str(f.name, 200).trim() || !str(f.licenseNo, 60).trim()) throw E('bad_request', 'اسم المنشأة ورقم الترخيص مطلوبان');
  if (!email || pass.length < 6) throw E('bad_request', 'البريد وكلمة سر (6 أحرف على الأقل) مطلوبان');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw E('email_exists', 'هذا البريد مسجل مسبقاً');
  if (db.prepare('SELECT 1 FROM facilities WHERE license_no=?').get(str(f.licenseNo, 60))) throw E('license_exists', 'رقم الترخيص مسجل مسبقاً');
  const id = 'FAC-' + ((db.prepare("SELECT MAX(CAST(SUBSTR(id,5) AS INTEGER)) m FROM facilities").get().m || 0) + 1);
  const near = db.prepare('SELECT AVG(lat) lat, AVG(lng) lng FROM facilities WHERE region=? AND lat IS NOT NULL').get(str(f.region, 80));
  tx(db, () => {
    db.prepare('INSERT INTO facilities(id,name,type,license_no,status,reg_date,country,region,city,address,phone,email,manager_name,manager_title,manager_phone,manager_email,lat,lng,daily_capacity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, str(f.name, 200).trim(), str(f.type, 60), str(f.licenseNo, 60), 'نشطة', todayIso(), str(f.country, 60) || 'اليمن', str(f.region, 80), str(f.city, 80), str(f.address, 200), str(f.phone, 30), str(f.email, 120), str(f.managerName, 120), str(f.managerTitle, 120), str(f.managerPhone, 30), email, nz(near && near.lat), nz(near && near.lng), 60);
    const role = a.role === 'Organization Admin' ? 'moh_admin' : 'hospital_manager';
    db.prepare('INSERT INTO users(facility_id,email,pass_hash,role_id,name,unit,employee_no,specialty,dept,permissions,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, email, auth.hashPassword(pass), role, str(f.managerName, 120) || str(a.username, 120) || 'مدير المنشأة', null, 'MGR-' + id.slice(4), 'إدارة المنشأة', 'الإدارة', 'صلاحيات إدارة المنشأة', a.status === 'غير نشط' ? 0 : 1, Date.now());
  });
  send(res, 200, { facility: facOut(db, db.prepare('SELECT * FROM facilities WHERE id=?').get(id)) });
};
H['PUT /api/facilities/:id'] = async (req, res, ctx, s, p) => {
  if (s.role_id !== 'moh_admin') throw E('forbidden', 'غير مصرح', 403);
  const db = ctx.db, b = await readJson(req, 20000), f = db.prepare('SELECT * FROM facilities WHERE id=? AND deleted=0').get(p.id);
  if (!f) throw E('not_found', 'المنشأة غير موجودة', 404);
  if (b.licenseNo && db.prepare('SELECT 1 FROM facilities WHERE license_no=? AND id<>?').get(str(b.licenseNo, 60), p.id)) throw E('license_exists', 'رقم الترخيص مسجل مسبقاً');
  Object.keys(FAC_FIELDS).forEach(k => { if (b[k] !== undefined && k !== 'region' && k !== 'country') db.prepare(`UPDATE facilities SET ${FAC_FIELDS[k]}=? WHERE id=?`).run(str(b[k], 200), p.id); });
  if (b.status !== undefined) {
    const st = String(b.status);
    if (st !== 'نشطة' && st !== 'موقوفة') throw E('bad_status', 'حالة المنشأة غير صالحة');
    db.prepare('UPDATE facilities SET status=? WHERE id=?').run(st, p.id);
  }
  send(res, 200, { facility: facOut(db, db.prepare('SELECT * FROM facilities WHERE id=?').get(p.id)) });
};
H['DELETE /api/facilities/:id'] = (req, res, ctx, s, p) => {
  if (s.role_id !== 'moh_admin') throw E('forbidden', 'غير مصرح', 403);
  const f = ctx.db.prepare('SELECT * FROM facilities WHERE id=? AND deleted=0').get(p.id);
  if (!f) throw E('not_found', 'المنشأة غير موجودة', 404);
  tx(ctx.db, () => { // soft delete: medical records are retained, access is blocked
    ctx.db.prepare("UPDATE facilities SET deleted=1, status='محذوفة' WHERE id=?").run(p.id);
    ctx.db.prepare('UPDATE users SET active=0 WHERE facility_id=?').run(p.id);
    ctx.db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE facility_id=?)').run(p.id);
  });
  send(res, 200, { ok: true });
};

H['POST /api/record/search'] = async (req, res, ctx, s) => {
  if (!['doctor', 'pharmacist', 'lab'].includes(s.role_id)) throw E('forbidden', 'البحث في السجل الموحد متاح للطبيب والصيدلي وفني المختبر فقط', 403);
  const db = ctx.db, nid = num((await readJson(req, 2000)).nationalId);
  if (nid.length !== 11) throw E('bad_request', 'الرقم الوطني يجب أن يكون 11 خانة');
  const row = db.prepare('SELECT p.* FROM patients p JOIN facilities f ON f.id=p.facility_id WHERE p.national_id=? AND f.deleted=0').get(nid);
  if (!row) throw E('not_found', 'لا يوجد مريض بهذا الرقم الوطني في السجل الموحد', 404);
  const rel = relationOf(db, s, row), full = JSON.parse(row.data), ts = Date.now();
  if (rel.type !== 'cross' && (s.role_id !== 'doctor' || rel.ad === s.email)) return send(res, 200, { patient: docForUser(db, s, row.id), access: 'own', owner: full.facilityName });
  const cross = rel.type === 'cross', view = V.crossView(s.role_id, full); view.rev = row.rev;
  tx(db, () => {
    db.prepare('INSERT INTO access_log(ts,user_email,name,role,facility_id,patient_id,kind) VALUES(?,?,?,?,?,?,?)').run(ts, s.email, s.name, TITLE[s.role_id], s.facility_id, row.id, cross ? 'cross' : 'view');
    if (cross) {
      auditRow(db, s.facility_id, s, '🔗 وصول إلى سجل مريض من منشأة أخرى (السجل الموحد)', `${full.name} (${full.fileNo})`, '-', 'المصدر: ' + full.facilityName);
      auditRow(db, row.facility_id, s, '🔗 تم الوصول إلى سجل مريض لديكم من منشأة أخرى', `${full.name} (${full.fileNo})`, '-', 'بواسطة: ' + s.facility_name + ' — ' + TITLE[s.role_id]);
    }
  });
  send(res, 200, { patient: view, access: cross ? 'cross' : 'colleague', owner: full.facilityName });
};
H['POST /api/emergency/search'] = async (req, res, ctx, s) => {
  if (s.role_id !== 'emergency') throw E('forbidden', 'غير مصرح', 403);
  const q = str((await readJson(req, 2000)).q, 60).trim();
  if (q.length < 2) return send(res, 200, { patients: [] });
  const like = '%' + q.replace(/[%_]/g, '') + '%';
  const rows = ctx.db.prepare('SELECT p.data FROM patients p JOIN facilities f ON f.id=p.facility_id WHERE f.deleted=0 AND (p.name LIKE ? OR p.file_no LIKE ? OR p.national_id LIKE ?) ORDER BY p.name LIMIT 8').all(like, like, like);
  send(res, 200, { patients: rows.map(r => V.viewFor('emergency', JSON.parse(r.data))) });
};
H['POST /api/emergency/open'] = async (req, res, ctx, s) => {
  if (s.role_id !== 'emergency') throw E('forbidden', 'غير مصرح', 403);
  const id = str((await readJson(req, 2000)).id, 60), r = ctx.db.prepare('SELECT p.data, p.facility_id FROM patients p JOIN facilities f ON f.id=p.facility_id WHERE p.id=? AND f.deleted=0').get(id);
  if (!r) throw E('not_found', 'المريض غير موجود', 404);
  const d = JSON.parse(r.data), ts = Date.now(), dev = str(req.headers['user-agent'], 80) + ' / Session-' + (1000 + Math.floor(Math.random() * 9000));
  tx(ctx.db, () => {
    ctx.db.prepare('INSERT INTO emergency_log(ts,user_email,user_name,facility_id,facility_name,patient_id,patient_name,date_text,time_text,reason,device) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(ts, s.email, s.name, s.facility_id, s.facility_name, id, `${d.name} (${d.fileNo})`, fmtDate(ts), fmtTime(ts), 'Emergency Access', dev);
    ctx.db.prepare('INSERT INTO access_log(ts,user_email,name,role,facility_id,patient_id,kind) VALUES(?,?,?,?,?,?,?)').run(ts, s.email, s.name, TITLE.emergency, s.facility_id, id, 'emergency');
    ctx.db.prepare('INSERT INTO audit_logs(facility_id,ts,ts_text,actor,actor_email,role,role_id,action,target,old_val,new_val) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(s.facility_id, ts, stamp(ts), s.name, s.email, TITLE.emergency, 'emergency', '🚨 وصول إلى ملف مريض عبر حالة الطوارئ', `${d.name} (${d.fileNo})`, '-', 'Emergency Access');
  });
  send(res, 200, { patient: V.viewFor('emergency', d) });
};

const SPEC_PREFIX = /^(طبيب|طب)\s+/;
H['GET /api/directory'] = (req, res, ctx, s) => {
  if (!['doctor', 'hospital_manager'].includes(s.role_id)) throw E('forbidden', 'غير مصرح', 403);
  const db = ctx.db, me = db.prepare('SELECT * FROM facilities WHERE id=?').get(s.facility_id), today = todayIso();
  const hav = (a, b) => { const R = 6371, t = x => x * Math.PI / 180, dl = t(b.lat - a.lat), dg = t(b.lng - a.lng), q = Math.sin(dl / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(dg / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(q))); };
  const list = db.prepare('SELECT * FROM facilities WHERE deleted=0 AND id<>?').all(s.facility_id).map(f => {
    const specs = Array.from(new Set(db.prepare("SELECT specialty FROM users WHERE facility_id=? AND role_id='doctor' AND active=1 AND deleted=0").all(f.id).map(x => String(x.specialty).replace(SPEC_PREFIX, ''))));
    const vt = db.prepare('SELECT COUNT(*) c FROM visits WHERE facility_id=? AND date=?').get(f.id, today).c;
    const km = me.lat != null && f.lat != null ? hav(me, f) : (me.region === f.region ? 15 : 300);
    return { id: f.id, name: f.name, region: f.region, km, load: Math.min(99, Math.round(100 * vt / Math.max(1, f.daily_capacity))), specs };
  });
  send(res, 200, { facilities: list });
};
H['POST /api/referral'] = async (req, res, ctx, s) => {
  if (s.role_id !== 'doctor') throw E('forbidden', 'غير مصرح', 403);
  const b = await readJson(req, 20000), db = ctx.db;
  const f = db.prepare('SELECT * FROM facilities WHERE id=? AND deleted=0 AND id<>?').get(str(b.facilityId, 20), s.facility_id);
  const mgr = f && db.prepare("SELECT * FROM users WHERE facility_id=? AND role_id='hospital_manager' AND active=1 AND deleted=0 ORDER BY id LIMIT 1").get(f.id);
  if (!mgr) throw E('not_found', 'المنشأة المستهدفة غير متاحة', 404);
  const ts = Date.now(), id = 'MSG-REF-' + ts + '-' + Math.floor(Math.random() * 1e4);
  const data = { id, date: stamp(ts), read: false, fromEmail: s.email, fromName: s.name, fromRole: `${TITLE.doctor} - ${s.facility_name}`, to: mgr.email, kind: 'referral', subject: str(b.subject, 200), body: str(b.body, 4000), payload: {} };
  db.prepare('INSERT INTO messages(id,facility_id,from_email,to_email,kind,ts,data) VALUES(?,?,?,?,?,?,?)').run(id, s.facility_id, s.email, mgr.email, 'referral', ts, JSON.stringify(data));
  db.prepare('INSERT INTO events(ts,facility_id,type,user_email) VALUES(?,?,?,?)').run(ts, s.facility_id, 'referrals', s.email);
  send(res, 200, { ok: true, to: f.name });
};

H['POST /api/import'] = async (req, res, ctx, s) => {
  if (!['moh_admin', 'hospital_manager'].includes(s.role_id)) throw E('forbidden', 'غير مصرح', 403);
  const db = ctx.db, b = await readJson(req, 2 * 1024 * 1024);
  const fac = s.role_id === 'hospital_manager' ? db.prepare('SELECT * FROM facilities WHERE id=?').get(s.facility_id) : db.prepare('SELECT * FROM facilities WHERE name=? AND deleted=0').get(str(b.facility, 200));
  if (!fac) throw E('bad_facility', 'اختر منشأة مسجلة في النظام قبل الاستيراد');
  const docEmail = String(b.doctor || '').toLowerCase();
  const doctor = docEmail && db.prepare("SELECT email FROM users WHERE email=? AND facility_id=? AND role_id='doctor' AND active=1 AND deleted=0").get(docEmail, fac.id);
  const out = { added: 0, merged: 0, linked: 0, skipped: 0, invalid: [] }, facNum = fac.id.slice(4);
  tx(db, () => arr(b.rows).slice(0, 2000).forEach((r, i) => {
    const nid = String(r && r.nationalId || '').replace(/\D/g, ''), name = str(r && r.name, 120).trim();
    if (nid.length !== 11 || !name) { out.skipped++; out.invalid.push({ line: i + 1, reason: 'بيانات غير صالحة' }); return; }
    const ex = db.prepare('SELECT * FROM patients WHERE national_id=?').get(nid);
    const basic = { name, age: r.age || '-', gender: r.gender || '-', phone: r.phone || '-', bloodType: r.bloodType || '-', nationalId: nid };
    const names = x => arr(x).map(v => str(v, 120).trim()).filter(v => v && !/^لا (توجد|يوجد)/.test(v)), uniq = (a, b) => Array.from(new Set(arr(a).concat(b)));
    const extra = { allergies: names(r.allergies), chronicDiseases: names(r.chronicDiseases), meds: names(r.medications) };
    if (ex) {
      const d = JSON.parse(ex.data), home = ex.facility_id === fac.id;
      if (home) Object.keys(basic).forEach(k => { if (basic[k] && basic[k] !== '-') d[k] = basic[k]; });
      d.allergies = uniq(d.allergies, extra.allergies); d.chronicDiseases = uniq(d.chronicDiseases, extra.chronicDiseases);
      extra.meds.forEach(n => { if (!arr(d.medications).some(m => m.name === n)) d.medications.unshift({ id: 'M-' + Date.now().toString(36) + Math.floor(Math.random() * 99), name: n, dosage: '-', duration: '-', doctor: 'مستورد', status: 'مستورد', facilityId: fac.id, facilityName: fac.name }); });
      if (!home) { // one national record: link the importing facility to it instead of duplicating
        setLink(db, ex.id, fac.id, doctor ? doctor.email : null); out.linked++;
        auditRow(db, fac.id, s, '🔗 ربط مريض مستورد بسجله الموحد القائم (دون إنشاء سجل مكرر)', `${d.name} (${d.fileNo})`, '-', 'مسجّل في: ' + d.facilityName);
      }
      V.savePatient(db, ex.facility_id, d); out.merged++; return;
    }
    const d = V.shell({}); Object.assign(d, basic, { allergies: extra.allergies, chronicDiseases: extra.chronicDiseases, medications: extra.meds.map((n, k) => ({ id: 'M-' + Date.now().toString(36) + k, name: n, dosage: '-', duration: '-', doctor: 'مستورد', status: 'مستورد' })), id: `PAT-${facNum}-${Date.now().toString(36)}${i}`, fileNo: `MRN-IMP-${facNum}-${Date.now().toString(36)}${i}`.toUpperCase(), currentVisitId: '-', lastVisitDateTime: '-', facilityName: fac.name, assignedDoctorEmail: doctor ? doctor.email : '' });
    V.savePatient(db, fac.id, d); out.added++;
  }));
  send(res, 200, out);
};

H['GET /api/command'] = (req, res, ctx, s) => { if (s.role_id !== 'moh_admin') throw E('forbidden', 'غير مصرح', 403); send(res, 200, commandCenter(ctx.db)); };
H['GET /api/governance'] = (req, res, ctx, s) => {
  if (!['moh_admin', 'hospital_manager'].includes(s.role_id)) throw E('forbidden', 'غير مصرح', 403);
  send(res, 200, governance(ctx.db, s.role_id === 'hospital_manager' ? s.facility_id : null));
};
H['POST /api/governance/status'] = async (req, res, ctx, s) => {
  if (!['moh_admin', 'hospital_manager'].includes(s.role_id)) throw E('forbidden', 'غير مصرح', 403);
  const b = await readJson(req, 2000), key = str(b.key, 200), st = str(b.status, 30);
  if (!key || !st) throw E('bad_request', 'طلب غير صالح');
  ctx.db.prepare('INSERT INTO alert_status(key,status,by_email,ts) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET status=excluded.status, by_email=excluded.by_email, ts=excluded.ts').run(key, st, s.email, Date.now());
  send(res, 200, { ok: true });
};

// ---------------------------------------------------------------- AI API keys (Ministry admin only; a full key is never sent back)
const needMoh = s => { if (s.role_id !== 'moh_admin') throw E('forbidden', 'غير مصرح', 403); };
const aikReport = (key, t) => { if (t.ok) aikeys.report(key, { ok: true }); else if (['invalid', 'billing', 'location', 'quota', 'transient'].includes(t.kind)) aikeys.report(key, Object.assign({ ok: false }, t)); };
H['GET /api/ai-keys'] = (req, res, ctx, s) => { needMoh(s); send(res, 200, { keys: aikeys.view(ctx.db), models: aiApi.MODELS }); };
H['POST /api/ai-keys'] = async (req, res, ctx, s) => {
  needMoh(s);
  const b = await readJson(req, 4000), c = aikeys.check(ctx.db, b.key);
  if (!c.ok) throw E(c.code, c.message);
  const t = await aiApi.testKey(c.key); // live check before saving: a key Google rejects is not stored
  if (!t.ok && (t.kind === 'invalid' || t.kind === 'billing')) throw E('key_rejected', 'رفضت Google هذا المفتاح: ' + t.msg, 422);
  const id = aikeys.add(ctx.db, c.key, b.label, s.email);
  aikReport(c.key, t);
  auditRow(ctx.db, null, s, 'إضافة مفتاح ذكاء اصطناعي', aikeys.mask(c.key), '-', t.ok ? 'مفحوص وصالح' : 'أُضيف مع تحذير: ' + t.msg);
  send(res, 200, { key: aikeys.view(ctx.db).find(x => x.id === id), test: t, keys: aikeys.view(ctx.db) });
};
H['POST /api/ai-keys/test'] = async (req, res, ctx, s) => {
  needMoh(s);
  const b = await readJson(req, 1000), list = aikeys.allKeys(ctx.db).filter(k => k.key && (b.id === 'all' ? k.enabled : k.id === b.id));
  if (!list.length) throw E('not_found', 'المفتاح غير موجود', 404);
  const results = {};
  for (const k of list.slice(0, 10)) { const t = await aiApi.testKey(k.key); aikReport(k.key, t); results[k.id] = t.ok ? { ok: true, model: t.model } : { ok: false, kind: t.kind, msg: t.msg }; }
  send(res, 200, { results, keys: aikeys.view(ctx.db) });
};
H['POST /api/ai-keys/toggle'] = async (req, res, ctx, s) => {
  needMoh(s);
  const b = await readJson(req, 1000), id = str(b.id, 40), k = aikeys.find(ctx.db, id);
  if (!k) throw E('not_found', 'المفتاح غير موجود', 404);
  if (k.source === 'env') throw E('env_key', 'هذا المفتاح من متغيرات البيئة؛ عدّله من إعدادات الخادم', 400);
  aikeys.setEnabled(ctx.db, id, !!b.enabled);
  auditRow(ctx.db, null, s, b.enabled ? 'تفعيل مفتاح ذكاء اصطناعي' : 'تعطيل مفتاح ذكاء اصطناعي', k.label + ' ' + aikeys.mask(k.key), '-', '-');
  send(res, 200, { keys: aikeys.view(ctx.db) });
};
H['POST /api/ai-keys/delete'] = async (req, res, ctx, s) => {
  needMoh(s);
  const b = await readJson(req, 1000), id = str(b.id, 40), k = aikeys.find(ctx.db, id);
  if (!k) throw E('not_found', 'المفتاح غير موجود', 404);
  if (k.source === 'env') throw E('env_key', 'هذا المفتاح من متغيرات البيئة؛ احذفه من إعدادات الخادم', 400);
  aikeys.remove(ctx.db, id);
  auditRow(ctx.db, null, s, 'حذف مفتاح ذكاء اصطناعي', k.label + ' ' + aikeys.mask(k.key), '-', '-');
  send(res, 200, { keys: aikeys.view(ctx.db) });
};

const PUBLIC = new Set(['POST /api/login']);
function match(method, url) {
  const key = method + ' ' + url;
  if (H[key]) return { h: H[key], p: {}, key };
  const m = /^\/api\/facilities\/([\w-]+)$/.exec(url);
  if (m) { const k = method + ' /api/facilities/:id'; if (H[k]) return { h: H[k], p: { id: m[1] }, key: k }; }
  return null;
}
async function handle(req, res, ctx) {
  const url = (req.url || '').split('?')[0], m = match(req.method, url);
  if (!m) return send(res, 404, { error: 'not_found', message: 'غير موجود' });
  try {
    let s = null;
    if (!PUBLIC.has(m.key)) { s = auth.authenticate(ctx.db, req); if (!s) return send(res, 401, { error: 'unauthorized', message: 'انتهت الجلسة، يرجى تسجيل الدخول' }); }
    await m.h(req, res, ctx, s, m.p);
  } catch (e) {
    if (e && e.code && e.status) return send(res, e.status, { error: e.code, message: e.message });
    console.error('[api]', req.method, url, e && e.stack || e);
    send(res, 500, { error: 'server_error', message: 'خطأ في الخادم' });
  }
}
module.exports = { handle, bootstrap, sync };
