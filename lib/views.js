'use strict';
const { classify } = require('./classify');
const { nz } = require('./db');

const BLOOD_TYPES = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const validBlood = b => BLOOD_TYPES.includes(String(b || '').trim());
const BASIC = ['id', 'fileNo', 'nationalId', 'name', 'age', 'gender', 'phone', 'bloodType', 'currentVisitId', 'lastVisitDateTime', 'assignedDoctorEmail', 'facilityName'];
const LISTS = ['allergies', 'chronicDiseases', 'visits', 'medications', 'labResults', 'imaging', 'dentalNotes', 'psychNotes', 'voiceNotes'];
const LIST_KEY = { visits: 'visitId' };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const arr = v => (Array.isArray(v) ? v : []);
const clone = o => JSON.parse(JSON.stringify(o));

function shell(d) {
  const o = {};
  BASIC.forEach(k => { o[k] = d[k] === undefined ? '' : d[k]; });
  o.pastPsychMeds = '-';
  LISTS.forEach(k => { o[k] = []; });
  return o;
}
const stripVisit = v => ({ visitId: v.visitId, date: v.date, time: v.time, doctor: v.doctor, hospital: v.hospital, diagnosis: '', treatment: '', notes: '', isToday: !!v.isToday, versions: [] });

/** What each role is allowed to READ of a patient document. */
const VIEW = {
  doctor: d => d,
  reception: d => Object.assign(shell(d), { visits: arr(d.visits).map(stripVisit) }),
  hospital_manager: d => shell(d),
  lab: d => Object.assign(shell(d), { labResults: arr(d.labResults) }),
  pharmacist: d => Object.assign(shell(d), { allergies: arr(d.allergies), chronicDiseases: arr(d.chronicDiseases), medications: arr(d.medications), labResults: arr(d.labResults) }),
  emergency: d => Object.assign(shell(d), { allergies: arr(d.allergies), chronicDiseases: arr(d.chronicDiseases), medications: arr(d.medications), labResults: arr(d.labResults), visits: arr(d.visits).slice(0, 3) })
};
function viewFor(role, doc) { const f = VIEW[role]; return f ? f(doc) : null; }

function itemKey(list, it) { return (it && (it[LIST_KEY[list] || 'id'])) || ((it && (it.name || it.testName || it.title || it.date || '')) + '|' + (it && (it.doctor || it.dentist || ''))); }
/** Union by id: incoming overrides same-id items, new items go first, nothing is ever deleted (medical records are retained). */
const ownerOf = (it, home) => (it && it.facilityId) || home;
/** Visit ids are not unique across facilities (a facility opening another facility's record reuses that record's current visit id).
 *  A visit whose id clashes with ANOTHER facility's visit but whose content differs is a new visit: it is kept under its own id instead of being dropped. */
const VISIT_FIELDS = ['date', 'doctor', 'diagnosis', 'treatment'];
const sameVisit = (a, b) => VISIT_FIELDS.every(f => String((a && a[f]) || '') === String((b && b[f]) || ''));
function fixVisitIdClashes(ex, inc, ctx) {
  const taken = new Set(ex.map(it => itemKey('visits', it)));
  const out = [];
  inc.forEach(it => {
    if (!it || typeof it !== 'object' || !it.visitId) { out.push(it); return; }
    const cur = ex.find(x => itemKey('visits', x) === itemKey('visits', it));
    if (!cur || ownerOf(cur, ctx.home) === ctx.fid || sameVisit(cur, it)) { out.push(it); return; } // not a clash / unchanged copy of the other facility's visit
    if (ex.some(x => ownerOf(x, ctx.home) === ctx.fid && sameVisit(x, it))) return; // already stored under its own id
    const tag = '-F' + (String(ctx.fid).replace(/\D/g, '') || 'X'); let id = it.visitId + tag, n = 2;
    while (taken.has(id)) id = it.visitId + tag + '-' + (n++);
    taken.add(id); out.push(Object.assign({}, it, { visitId: id }));
  });
  return out;
}
/** ctx = { fid, fname, home }: an item may only be changed by the facility that owns it; new items are stamped with the writer's facility. */
function unionList(list, existing, incoming, ctx) {
  const ex = arr(existing); let inc = arr(incoming);
  if (list === 'allergies' || list === 'chronicDiseases') return Array.from(new Set(ex.concat(inc)));
  const stamp = it => (it && typeof it === 'object' ? Object.assign({}, it, { facilityId: ctx.fid, facilityName: ctx.fname }) : it);
  if (list === 'visits') inc = fixVisitIdClashes(ex, inc, ctx);
  const byKey = new Map(inc.map(it => [itemKey(list, it), it]));
  const seen = new Set();
  const merged = ex.map(it => { const k = itemKey(list, it); seen.add(k); return byKey.has(k) && ownerOf(it, ctx.home) === ctx.fid ? stamp(byKey.get(k)) : it; });
  const added = inc.filter(it => !seen.has(itemKey(list, it))).map(stamp);
  return added.concat(merged);
}

/** Merge an incoming (client) document into the stored one according to what the role may WRITE. */
function mergeDoc(role, existing, incoming, ctx) {
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const base = existing ? clone(existing) : shell({});
  const setScalar = keys => keys.forEach(k => { if (inc[k] !== undefined && typeof inc[k] !== 'object') base[k] = inc[k]; });
  const scalarBasic = BASIC.filter(k => k !== 'id' && k !== 'facilityName');
  const isHome = ctx.isHome !== false; // demographics belong to the facility holding the record
  if (role === 'doctor') {
    if (isHome) Object.keys(inc).forEach(k => { if (!LISTS.includes(k) && !['id', 'facilityName', 'rev', '_s'].includes(k) && typeof inc[k] !== 'object') base[k] = inc[k]; });
    LISTS.forEach(k => { if (inc[k] !== undefined) base[k] = unionList(k, base[k], inc[k], ctx); });
  } else if (role === 'reception' || role === 'hospital_manager') {
    if (isHome) setScalar(scalarBasic);
    // blood type is clinical identity data: reception may set it only while the file has none, never overwrite a recorded one
    if (existing && validBlood(existing.bloodType)) base.bloodType = existing.bloodType;
    if (role === 'reception') {
      const have = new Set(arr(base.visits).map(v => v.visitId));
      const fresh = arr(inc.visits).filter(v => v && v.visitId && !have.has(v.visitId)).map(v => Object.assign(stripVisit(v), { facilityId: ctx.fid, facilityName: ctx.fname }));
      base.visits = fresh.concat(arr(base.visits));
    }
  } else if (role === 'lab') {
    base.labResults = unionList('labResults', base.labResults, inc.labResults, ctx);
  } else if (role === 'pharmacist') {
    base.medications = unionList('medications', base.medications, inc.medications, ctx);
  } else return null;
  LISTS.forEach(k => { if (!Array.isArray(base[k])) base[k] = []; });
  base.medications.forEach((m, i) => { if (m && !m.id) m.id = 'M-' + Date.now().toString(36) + i; });
  return base;
}

function indexPatient(db, facilityId, d) {
  const id = d.id;
  db.prepare('DELETE FROM visits WHERE patient_id=?').run(id);
  const ins = db.prepare('INSERT OR REPLACE INTO visits(patient_id,visit_id,facility_id,date,doctor,diagnosis,syndrome) VALUES(?,?,?,?,?,?,?)');
  arr(d.visits).forEach(v => {
    if (!v || !v.visitId || !DATE_RE.test(String(v.date || ''))) return;
    ins.run(id, String(v.visitId), v.facilityId || facilityId, v.date, nz(v.doctor), String(v.diagnosis || ''), classify(v.diagnosis));
  });
  db.prepare('DELETE FROM conditions WHERE patient_id=?').run(id);
  const ic = db.prepare('INSERT OR IGNORE INTO conditions(patient_id,facility_id,name) VALUES(?,?,?)');
  arr(d.chronicDiseases).forEach(c => { if (c) ic.run(id, facilityId, String(c)); });
}

/** Insert or update a patient row (+ derived analytics rows). */
function savePatient(db, facilityId, d, rev) {
  const now = Date.now();
  const ex = db.prepare('SELECT rev FROM patients WHERE id=?').get(d.id);
  const doctor = String(d.assignedDoctorEmail || '').toLowerCase() || null;
  if (ex) db.prepare('UPDATE patients SET file_no=?, national_id=?, name=?, assigned_doctor=?, rev=?, updated_at=?, data=? WHERE id=?')
    .run(nz(d.fileNo), nz(String(d.nationalId || '').replace(/\D/g, '') || null), nz(d.name), doctor, (rev || ex.rev + 1), now, JSON.stringify(d), d.id);
  else db.prepare('INSERT INTO patients(id,facility_id,file_no,national_id,name,assigned_doctor,rev,updated_at,data) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(d.id, facilityId, nz(d.fileNo), nz(String(d.nationalId || '').replace(/\D/g, '') || null), nz(d.name), doctor, rev || 1, now, JSON.stringify(d));
  indexPatient(db, facilityId, d);
}

/** Own facility (home or linked): role view; imaging / dental / psych notes stay private to the facility that wrote them. */
function ownView(role, doc, ctx) {
  const base = viewFor(role, doc); if (!base) return null;
  if (ctx.home === ctx.fid) return base;
  const v = clone(base);
  ['imaging', 'dentalNotes', 'psychNotes'].forEach(k => { v[k] = arr(v[k]).filter(it => ownerOf(it, ctx.home) === ctx.fid); });
  return v;
}
/** Unified-record lookup from ANOTHER facility: only what the role needs (history, allergies, chronic diseases, medications, lab results). */
const CROSS = { doctor: ['allergies', 'chronicDiseases', 'visits', 'medications', 'labResults'], pharmacist: ['allergies', 'medications'], lab: ['labResults'] };
function crossView(role, doc) {
  const keys = CROSS[role]; if (!keys) return null;
  const o = shell(doc); keys.forEach(k => { o[k] = clone(arr(doc[k])); });
  o.assignedDoctorEmail = ''; o._ext = true; o.ownerFacilityName = doc.facilityName || '';
  return o;
}

module.exports = { BLOOD_TYPES, validBlood, BASIC, shell, viewFor, ownView, crossView, ownerOf, mergeDoc, savePatient, indexPatient, unionList, arr };
