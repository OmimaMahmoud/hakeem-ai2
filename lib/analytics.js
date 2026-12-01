'use strict';
const { getSetting } = require('./db');

const OFF = 3 * 3600e3;
const todayIso = () => new Date(Date.now() + OFF).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dowOf = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
const SYN = { resp: 'أعراض تنفسية', gi: 'أعراض معوية', fever: 'حمّى غير مفسّرة' };
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);

/** Day-of-week-adjusted excess detection (simplified Farrington-style): expected counts = the region's own 25-day
 *  baseline mean x the NATIONAL weekday pattern (stable, so small regions are not misled by few samples); the alert needs a Poisson z-score > 3.5, >= +50% and >= 12 cases. */
function analyse(series /* {iso: n} for baseline+recent */, today, dowFactor /* optional national weekday pattern */) {
  const base = [], recent = [];
  for (let i = 28; i >= 4; i--) { const d = addDays(today, -i); base.push({ d, n: series[d] || 0, w: dowOf(d) }); }
  for (let i = 3; i >= 1; i--) { const d = addDays(today, -i); recent.push({ d, n: series[d] || 0, w: dowOf(d) }); }
  const overall = mean(base.map(x => x.n));
  const byDow = {}; base.forEach(x => { (byDow[x.w] = byDow[x.w] || []).push(x.n); });
  const exp = recent.map(x => (dowFactor ? overall * dowFactor[x.w] : byDow[x.w] && byDow[x.w].length >= 2 ? mean(byDow[x.w]) : overall));
  const O = recent.reduce((a, x) => a + x.n, 0), E = exp.reduce((a, b) => a + b, 0);
  const z = (O - E) / Math.sqrt(E + 1), pct = E > 0 ? Math.round((O / E - 1) * 100) : (O > 0 ? 999 : 0);
  return { mean: overall, recent: O / 3, expected: E / 3, observed: O, z, pct, alert: z > 3.5 && pct >= 50 && O >= 12 };
}

function commandCenter(db) {
  const today = todayIso(), from = addDays(today, -28);
  const regions = db.prepare('SELECT DISTINCT region FROM facilities WHERE deleted=0 ORDER BY region').all().map(x => x.region);
  const rows = db.prepare(`SELECT v.syndrome s, f.region r, v.facility_id fid, v.date d, COUNT(*) c FROM visits v JOIN facilities f ON f.id=v.facility_id
    WHERE v.syndrome IS NOT NULL AND v.date >= ? AND f.deleted=0 GROUP BY v.syndrome, f.region, v.facility_id, v.date`).all(from);
  const fRegion = {}; db.prepare('SELECT id, region FROM facilities WHERE deleted=0').all().forEach(f => { fRegion[f.id] = f.region; });
  const out = { today, syn: {}, labels: SYN, regions };
  Object.keys(SYN).forEach(s => {
    const perRegion = {}, perFac = {};
    rows.filter(x => x.s === s).forEach(x => { (perRegion[x.r] = perRegion[x.r] || {})[x.d] = ((perRegion[x.r] || {})[x.d] || 0) + x.c; (perFac[x.fid] = perFac[x.fid] || {})[x.d] = x.c; });
    const nat = {}; Object.keys(perRegion).forEach(r => Object.keys(perRegion[r]).forEach(d => { nat[d] = (nat[d] || 0) + perRegion[r][d]; }));
    const dowFactor = (() => {
      const per = {}, all = []; for (let i = 28; i >= 4; i--) { const d = addDays(today, -i), n = nat[d] || 0; (per[dowOf(d)] = per[dowOf(d)] || []).push(n); all.push(n); }
      const m = mean(all), f = []; for (let w = 0; w < 7; w++) f[w] = m > 0 && per[w] && per[w].length ? Math.min(3, Math.max(0.1, mean(per[w]) / m)) : 1; return f;
    })();
    const list = regions.map(r => {
      const ser = perRegion[r] || {}, a = analyse(ser, today, dowFactor);
      const chart = []; for (let i = 13; i >= 0; i--) chart.push(ser[addDays(today, -i)] || 0);
      const facs = Object.keys(perFac).filter(id => fRegion[id] === r && analyse(perFac[id], today, dowFactor).pct >= 30 && analyse(perFac[id], today, dowFactor).observed >= 3).length;
      return Object.assign({ r, series: chart, facilitiesAffected: facs }, a);
    });
    const national = []; for (let i = 13; i >= 0; i--) { const d = addDays(today, -i); national.push(regions.reduce((s, r) => s + ((perRegion[r] || {})[d] || 0), 0)); }
    const al = list.filter(x => x.alert).sort((a, b) => b.z - a.z)[0] || null;
    out.syn[s] = { regions: list, national, alert: al ? { r: al.r, pct: al.pct, z: al.z, n: al.facilitiesAffected || 1 } : null };
  });
  // KPIs computed from the registry (no estimates)
  const ev = t => db.prepare('SELECT COUNT(*) c FROM events WHERE type=?').get(t).c;
  const ev30 = t => db.prepare('SELECT COUNT(*) c FROM events WHERE type=? AND ts >= ?').get(t, Date.now() - 30 * 864e5).c;
  const cost = { err: Number(getSetting(db, 'cost_err', 1000000)), dup: Number(getSetting(db, 'cost_dup', 40000)) };
  const k = {};
  ['errorsPrevented', 'duplicatesAvoided', 'overrides', 'referrals', 'voiceNotes'].forEach(t => { k[t] = ev(t); k[t + '30'] = ev30(t); });
  k.savings = k.errorsPrevented * cost.err + k.duplicatesAvoided * cost.dup;
  k.savings30 = k.errorsPrevented30 * cost.err + k.duplicatesAvoided30 * cost.dup;
  k.facilities = db.prepare('SELECT COUNT(*) c FROM facilities WHERE deleted=0').get().c;
  k.patients = db.prepare('SELECT COUNT(*) c FROM patients p JOIN facilities f ON f.id=p.facility_id WHERE f.deleted=0').get().c;
  k.users = db.prepare("SELECT COUNT(*) c FROM users WHERE deleted=0 AND active=1 AND role_id<>'moh_admin'").get().c;
  k.visits30 = db.prepare('SELECT COUNT(*) c FROM visits WHERE date >= ?').get(addDays(today, -29)).c;
  k.visitsToday = db.prepare('SELECT COUNT(*) c FROM visits WHERE date = ?').get(today).c;
  out.kpis = k; out.cost = cost;
  out.top = db.prepare('SELECT diagnosis name, COUNT(*) c FROM visits WHERE date >= ? AND diagnosis<>\'\' GROUP BY diagnosis ORDER BY c DESC LIMIT 8').all(addDays(today, -29));
  out.conditions = db.prepare('SELECT cd.name AS name, COUNT(*) AS c FROM conditions cd JOIN facilities f ON f.id=cd.facility_id WHERE f.deleted=0 GROUP BY cd.name ORDER BY c DESC LIMIT 6').all();
  out.byRegion = db.prepare(`SELECT f.region r, COUNT(DISTINCT f.id) facilities, (SELECT COUNT(*) FROM patients p JOIN facilities g ON g.id=p.facility_id WHERE g.region=f.region AND g.deleted=0) patients,
      (SELECT COUNT(*) FROM visits v JOIN facilities g ON g.id=v.facility_id WHERE g.region=f.region AND v.date >= ?) visits30 FROM facilities f WHERE f.deleted=0 GROUP BY f.region ORDER BY visits30 DESC`).all(addDays(today, -29));
  return out;
}

/** Access-abuse detection over the real access log (last 7 days). facilityId=null -> national view. */
function governance(db, facilityId) {
  const since = Date.now() - 7 * 864e5;
  const rows = db.prepare(`SELECT a.ts t, a.user_email email, a.name, a.role, a.patient_id pid, a.kind, COALESCE(f.name,'-') facility
    FROM access_log a LEFT JOIN facilities f ON f.id=a.facility_id WHERE a.ts >= ? ${facilityId ? 'AND a.facility_id = ?' : ''} ORDER BY a.ts`).all(...(facilityId ? [since, facilityId] : [since]));
  const by = {}; rows.forEach(e => { (by[e.email] = by[e.email] || []).push(e); });
  const alerts = [], yemenHour = ms => new Date(ms + OFF).getUTCHours();
  Object.values(by).forEach(list => {
    const u = list[0]; let best = 0, bestT = 0;
    for (let i = 0; i < list.length; i++) { const set = new Set(); for (let j = i; j < list.length && list[j].t - list[i].t <= 600000; j++) set.add(list[j].pid); if (set.size > best) { best = set.size; bestT = list[i].t; } }
    const base = { who: u.name, role: u.role, facility: u.facility };
    if (best >= 15) alerts.push(Object.assign({ key: 'burst:' + u.email + ':' + bestT, sev: 'high', title: 'وصول جماعي سريع لملفات المرضى', detail: `فتح ${best} ملف مريض خلال 10 دقائق`, t: bestT }, base));
    const off = list.filter(e => { const h = yemenHour(e.t); return h >= 0 && h < 5; });
    if (off.length >= 3) alerts.push(Object.assign({ key: 'off:' + u.email + ':' + new Date(off[0].t + OFF).toISOString().slice(0, 10), sev: 'medium', title: 'وصول في ساعات غير معتادة', detail: `${off.length} عمليات وصول بين منتصف الليل والخامسة فجراً`, t: off[0].t }, base));
    const em = list.filter(e => e.kind === 'emergency');
    if (em.length >= 3) alerts.push(Object.assign({ key: 'em:' + u.email, sev: 'high', title: 'استخدام متكرر لوصول الطوارئ', detail: `${em.length} عمليات وصول طوارئ`, t: em[em.length - 1].t }, base));
  });
  const st = {}; db.prepare('SELECT key, status FROM alert_status').all().forEach(x => { st[x.key] = x.status; });
  return { alerts: alerts.sort((a, b) => b.t - a.t), status: st };
}

module.exports = { commandCenter, governance, analyse, todayIso, addDays };
