'use strict';
/**
 * إضافة: 15 مريضاً زاروا منشآت عديدة (2 إلى 4 منشآت) مع استبعاد مستشفى الحكيم تماماً.
 * إذا لم يكن في قاعدة البيانات مرضى خارج مستشفى الحكيم، ينشئ مرضى تجريبيين جدداً
 * في منشآت غير مستشفى الحكيم ويربطهم بـ 2 إلى 4 منشآت أخرى.
 */
const fs = require('fs');
const path = require('path');

const OFF = 3 * 3600e3; // اليمن UTC+3
const todayIso = () => new Date(Date.now() + OFF).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, a) => a[Math.floor(r() * a.length)];
const hm = (h, m) => `${String(h % 12 === 0 ? 12 : h % 12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'ص' : 'م'}`;
const stripSpec = s => String(s || '').replace(/^(طبيب|طب)\s+/, '');

const GI = /إسهال|اسهال|كوليرا|التهاب معدة وأمعاء|التهاب المعدة والأمعاء|تسمم غذائي|قيء|جفاف|زحار/;
const RESP = /سعال|كحة|التهاب رئوي|التهاب الشعب|ربو|ضيق نفس|ضيق تنفس|التهاب الجهاز التنفسي|زكام|إنفلونزا|انفلونزا/;
const FEVER = /حمى|حمّى|ملاريا|ضنك|تيفوئيد/;
const classify = d => (GI.test(d) ? 'gi' : RESP.test(d) ? 'resp' : FEVER.test(d) ? 'fever' : null);

const DX = {
  'باطنية': [['متابعة السكري وضبط مستوى السكر', 'ضبط جرعة الميتفورمين'], ['متابعة ارتفاع ضغط الدم', 'الاستمرار على الخافض'], ['التهاب المعدة والقرحة الهضمية', 'مثبط مضخة البروتون'], ['فقر الدم بعوز الحديد', 'مكمل حديد']],
  'قلب': [['متابعة مرض الشريان التاجي', 'أسبرين وستاتين'], ['قصور القلب المزمن', 'مدر وحاصر بيتا'], ['عدم انتظام ضربات القلب', 'تخطيط قلب']],
  'أطفال': [['التهاب الحلق واللوزتين', 'مضاد حيوي وخافض حرارة'], ['تطعيمات دورية', 'إعطاء الجرعة المقررة'], ['فقر الدم عند الأطفال', 'مكمل حديد']],
  'نساء وولادة': [['متابعة حمل (الثلث الثاني)', 'حمض الفوليك وحديد'], ['اضطراب الدورة الشهرية', 'فحوص هرمونية']],
  'جراحة عامة': [['فتق إربي', 'تقييم لإصلاح جراحي'], ['خراج جلدي', 'شق وتصريف ومضاد حيوي']],
  'عظام': [['خشونة مفصل الركبة', 'مسكن ومعالجة طبيعية'], ['التواء الكاحل', 'رباط ضاغط وراحة']],
  'أعصاب': [['الصداع النصفي', 'علاج وقائي'], ['الصرع - متابعة', 'تعديل جرعة مضاد الصرع']],
  'طب نفسي': [['اضطراب القلق العام', 'علاج دوائي وجلسات سلوكية']],
  'جلدية': [['التهاب الجلد التأتبي', 'مرطب وستيرويد موضعي']],
  'أنف وأذن وحنجرة': [['التهاب الجيوب الأنفية', 'غسول أنفي ومضاد حيوي']],
  'عيون': [['التهاب الملتحمة', 'قطرة مضاد حيوي']],
  'مسالك بولية': [['حصى الكلى', 'مسكن وسوائل']],
  'طب أسنان': [['تسوس عميق', 'حشوة علاجية'], ['التهاب اللثة', 'تنظيف وتعقيم']],
  'طوارئ': [['إصابة رضية بسيطة', 'تضميد ومسكن'], ['ألم صدر - استبعاد قلبي', 'تخطيط قلب وأنزيمات']],
  'أورام': [['متابعة سرطان الثدي بعد العلاج', 'فحوص دورية وعلاج هرموني'], ['متابعة أورام الدم', 'تحاليل دورية']],
  'طب عام': [['إرهاق وصداع', 'راحة وسوائل وفحوص أساسية'], ['ألم عضلي', 'مسكن']]
};

const MEDS = [
  ['Metformin 850mg', 'مرتين يوميًا', '3 أشهر'],
  ['Amlodipine 5mg', 'قرص صباحًا', 'مستمر'],
  ['Omeprazole 20mg', 'قرص قبل الإفطار', '8 أسابيع'],
  ['Ferrous Sulfate 200mg', 'قرص مرتين يوميًا', '3 أشهر'],
  ['Atorvastatin 20mg', 'قرص مساءً', 'مستمر'],
  ['Levothyroxine 100mcg', 'قرص صباحًا', 'مستمر']
];

const L = (n, v, range, flag, crit) => ({ testName: n, resultValue: v, normalRange: range, statusFlag: flag, isCritical: crit, drugEffect: '-' });
const LABS = [
  r => { const v = +(5.2 + r() * 6.5).toFixed(1); return L('HbA1c', v + '%', '4.0-5.6%', v <= 5.6 ? 'طبيعي' : v >= 10.5 ? 'حرج' : 'مرتفع', v >= 10.5); },
  r => { const v = Math.round(70 + r() * 230); return L('Fasting Glucose', v + ' mg/dL', '70-100', v <= 100 ? 'طبيعي' : v >= 300 ? 'حرج' : 'مرتفع', v >= 300); },
  r => { const v = +(0.6 + r() * 2.6).toFixed(1); return L('Creatinine', v + ' mg/dL', '0.6-1.3', v <= 1.3 ? 'طبيعي' : v >= 3 ? 'حرج' : 'مرتفع', v >= 3); },
  r => { const v = +(5.8 + r() * 9.5).toFixed(1); return L('Hemoglobin', v + ' g/dL', '12-16', v < 7 ? 'حرج' : v < 12 ? 'منخفض' : 'طبيعي', v < 7); },
  r => { const v = Math.round(70 + r() * 120); return L('LDL Cholesterol', v + ' mg/dL', '<100', v < 100 ? 'طبيعي' : 'مرتفع', false); }
];

const DEMO_NAMES = [
  ['ياسين عبد الله الشرعبي', 'أنثى', 28],
  ['بشير محمد الحيمي', 'ذكر', 35],
  ['رنا خالد المخلافي', 'أنثى', 24],
  ['فهد علي الزبيري', 'ذكر', 41],
  ['سارة حسن الأغبري', 'أنثى', 31],
  ['ماجد صالح الصبري', 'ذكر', 46],
  ['ندى أحمد الرداعي', 'أنثى', 29],
  ['وائل سعيد الذبحاني', 'ذكر', 38],
  ['أمل محمود الشامي', 'أنثى', 27],
  ['زياد عادل العواضي', 'ذكر', 33],
  ['مرام نبيل الحمادي', 'أنثى', 22],
  ['هيثم جمال الكحلاني', 'ذكر', 44],
  ['لمى طارق الحكيمي', 'أنثى', 30],
  ['رائد فؤاد المقبلي', 'ذكر', 36],
  ['إيناس عمر البعداني', 'أنثى', 26]
];

const isHakeem = name => /حكيم|hakeem/i.test(String(name || ''));
const getSetting = (db, k) => { const x = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return x ? x.value : ''; };
const setSetting = (db, k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
const q = v => `"${String(v).replace(/"/g, '""')}"`;

function printList(list, log) {
  log('\n================ مرضى زاروا منشآت عديدة (عدا مستشفى الحكيم) ================');
  list.forEach(x => log(`${x.nid}  |  ${x.name}  |  ${x.n} منشآت  |  ${x.visits} زيارة  |  ${x.facilities.join(' ، ')}`));
  log('=============================================================================\n');
}

function ensureSharedDemo(db, outDir, log) {
  log = log || console.log;
  if (process.env.DEMO_TOPUP === '0') return 0;

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x => x.name);
  const missing = ['patients', 'patient_links', 'visits', 'users', 'facilities', 'settings'].filter(t => !tables.includes(t));
  if (missing.length) {
    log('shared-demo: تم التخطي — جداول ناقصة في قاعدة بياناتك: ' + missing.join(', '));
    return 0;
  }

  if (getSetting(db, 'shared_demo_v4') === '1') {
    if (process.env.SHARED_DEMO_PRINT === '1') {
      try { printList(JSON.parse(getSetting(db, 'shared_demo_list_v4') || '[]'), log); } catch (_) {}
    }
    return 0;
  }

  const r = rng(888004);
  const today = todayIso();
  const list = [];

  const nonHakeemFacilities = db
    .prepare('SELECT id, name FROM facilities WHERE deleted=0 ORDER BY rowid')
    .all()
    .filter(f => !isHakeem(f.name));

  if (nonHakeemFacilities.length < 2) {
    log('shared-demo: لا توجد منشآت كافية غير مستشفى الحكيم في قاعدة البيانات.');
    return 0;
  }

  const fallbackDr = db.prepare("SELECT name, email, specialty FROM users WHERE role_id='doctor' AND active=1 AND deleted=0 LIMIT 1").get()
    || { name: 'طبيب عام', email: 'doctor@hakeem.local', specialty: 'طب عام' };

  let bases = db
    .prepare('SELECT id, facility_id, data FROM patients ORDER BY rowid DESC LIMIT 120')
    .all()
    .filter(row => {
      try {
        const d = JSON.parse(row.data);
        return !isHakeem(d.facilityName);
      } catch (_) {
        return false;
      }
    });

  const existingNids = new Set(
    db.prepare('SELECT national_id FROM patients').all().map(x => String(x.national_id || ''))
  );

  // إذا لم يتوفر 15 مريضاً خارج مستشفى الحكيم، ننشئ مرضى جدداً داخل منشآت غير مستشفى الحكيم
  if (bases.length < 15) {
    const needed = 15 - bases.length;
    for (let k = 0; k < needed; k++) {
      const info = DEMO_NAMES[k % DEMO_NAMES.length];
      const homeFac = nonHakeemFacilities[k % nonHakeemFacilities.length];
      let nid = String(29000000000 + Math.floor(r() * 69000000000));
      while (existingNids.has(nid)) {
        nid = String(29000000000 + Math.floor(r() * 69000000000));
      }
      existingNids.add(nid);

      const pid = `PAT-V4-${Date.now()}-${k}`;
      const newDoc = {
        id: pid,
        nationalId: nid,
        name: info[0],
        gender: info[1],
        age: info[2],
        phone: `77${String(Math.floor(1000000 + r() * 8999999))}`,
        facilityId: homeFac.id,
        facilityName: homeFac.name,
        chronicConditions: [],
        allergies: [],
        medications: [],
        labResults: [],
        visits: []
      };

      db.prepare('INSERT INTO patients(id, national_id, facility_id, data, rev, updated_at) VALUES(?,?,?,?,1,?)')
        .run(pid, nid, homeFac.id, JSON.stringify(newDoc), Date.now());

      bases.push({ id: pid, facility_id: homeFac.id, data: JSON.stringify(newDoc) });
    }
  }

  bases = bases.slice(0, 15);

  db.exec('BEGIN');
  try {
    bases.forEach((row, idx) => {
      const doc = JSON.parse(row.data);
      const home = row.facility_id;
      doc.visits = Array.isArray(doc.visits) ? doc.visits : [];
      doc.medications = Array.isArray(doc.medications) ? doc.medications : [];
      doc.labResults = Array.isArray(doc.labResults) ? doc.labResults : [];

      const pool = nonHakeemFacilities.filter(f => f.id !== home);
      const sourcePool = pool.length >= 2 ? pool : nonHakeemFacilities;
      const maxPick = Math.min(4, sourcePool.length);
      const minPick = Math.min(2, maxPick);
      const count = minPick + Math.floor(r() * (maxPick - minPick + 1));

      const available = sourcePool.slice();
      const chosenFacilities = [];
      while (chosenFacilities.length < count && available.length > 0) {
        const picked = available.splice(Math.floor(r() * available.length), 1)[0];
        chosenFacilities.push(picked);
      }

      const seen = [];
      if (!isHakeem(doc.facilityName) && doc.facilityName) {
        seen.push(doc.facilityName);
      }

      chosenFacilities.forEach((f, j) => {
        const docs = db.prepare("SELECT name, email, specialty FROM users WHERE facility_id=? AND role_id='doctor' AND active=1 AND deleted=0").all(f.id);
        const anyUser = db.prepare("SELECT name, email, specialty FROM users WHERE facility_id=? AND active=1 AND deleted=0 LIMIT 1").get(f.id);
        const dr = docs.length ? pick(r, docs) : (anyUser || fallbackDr);
        const lab = db.prepare("SELECT unit FROM users WHERE facility_id=? AND role_id='lab' AND active=1 AND deleted=0 LIMIT 1").get(f.id);

        const nVis = 1 + Math.floor(r() * 2);
        for (let v = 0; v < nVis; v++) {
          const date = addDays(today, -(3 + Math.floor(r() * 55)));
          const dxList = DX[stripSpec(dr.specialty)] || DX['طب عام'];
          const dx = pick(r, dxList);
          doc.visits.push({
            visitId: `VST-2026-V4-${String(f.id).slice(-4)}-${idx + 1}-${v}${j}`,
            date,
            time: hm(8 + Math.floor(r() * 7), Math.floor(r() * 60)),
            doctor: dr.name,
            hospital: f.name,
            diagnosis: dx[0],
            treatment: dx[1],
            notes: 'زيارة في منشأة ضمن السجل الموحد (عدا مستشفى الحكيم).',
            isToday: false,
            versions: [],
            facilityId: f.id,
            facilityName: f.name
          });
        }

        if (r() < 0.6) {
          const md = pick(r, MEDS);
          doc.medications.unshift({
            id: `M-V4-${idx}-${j}`,
            name: md[0],
            dosage: md[1],
            duration: md[2],
            doctor: dr.name,
            status: 'تم الصرف',
            facilityId: f.id,
            facilityName: f.name
          });
        }

        if (r() < 0.5) {
          const lb = pick(r, LABS)(r);
          doc.labResults.unshift(Object.assign(lb, {
            id: `L-V4-${idx}-${j}`,
            date: addDays(today, -(3 + Math.floor(r() * 50))),
            labName: (lab && lab.unit) || f.name,
            approved: true,
            version: 1,
            lastModifiedAt: '-',
            facilityId: f.id,
            facilityName: f.name
          }));
        }

        db.prepare('INSERT OR REPLACE INTO patient_links(patient_id,facility_id,assigned_doctor,linked_at) VALUES(?,?,?,?)')
          .run(doc.id, f.id, dr.email || fallbackDr.email, Date.now());

        if (!seen.includes(f.name)) {
          seen.push(f.name);
        }
      });

      doc.visits.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      db.prepare('UPDATE patients SET data=?, rev=rev+1, updated_at=? WHERE id=?')
        .run(JSON.stringify(doc), Date.now(), doc.id);

      db.prepare('DELETE FROM visits WHERE patient_id=?').run(doc.id);
      const ins = db.prepare('INSERT OR REPLACE INTO visits(patient_id,visit_id,facility_id,date,doctor,diagnosis,syndrome) VALUES(?,?,?,?,?,?,?)');
      doc.visits.forEach(v => {
        if (v && v.visitId && /^\d{4}-\d{2}-\d{2}$/.test(String(v.date || ''))) {
          ins.run(
            doc.id,
            String(v.visitId),
            v.facilityId || home,
            v.date,
            v.doctor == null ? null : v.doctor,
            String(v.diagnosis || ''),
            classify(v.diagnosis)
          );
        }
      });

      list.push({
        nid: doc.nationalId,
        name: doc.name,
        n: seen.length,
        visits: doc.visits.length,
        facilities: seen
      });
    });

    setSetting(db, 'shared_demo_list_v4', JSON.stringify(list));
    setSetting(db, 'shared_demo_v4', '1');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }

  if (outDir) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'shared-patients.csv'),
        '\ufeff' + ['national_id,name,facilities_visited,total_visits,facilities']
          .concat(list.map(x => [x.nid, x.name, x.n, x.visits, x.facilities.join(' | ')].map(q).join(',')))
          .join('\n') + '\n'
      );
    } catch (_) {}
  }

  printList(list, log);
  return list.length;
}

module.exports = { ensureSharedDemo };