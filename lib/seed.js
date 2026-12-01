'use strict';
/**
 * Demo-data generator. Creates 20 isolated facilities, each with its own staff (all specialties),
 * patients with many different diseases, 45 days of visit history, inbox messages and access logs.
 * ALL DATA IS SYNTHETIC (no real patients). Run `npm run reseed` to rebuild from scratch.
 */
const fs = require('fs');
const path = require('path');
const { tx, nz, setSetting, getSetting } = require('./db');
const { hashPassword } = require('./auth');
const { classify } = require('./classify');
const { savePatient } = require('./views');

const OFF = 3 * 3600e3; // Yemen = UTC+3
const todayIso = () => new Date(Date.now() + OFF).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dowOf = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
const fmtDate = ts => new Date(ts).toLocaleDateString('ar-YE', { timeZone: 'Asia/Aden' });
const fmtTime = ts => new Date(ts).toLocaleTimeString('ar-YE', { timeZone: 'Asia/Aden', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const stamp = ts => fmtDate(ts) + ' - ' + fmtTime(ts);
const yemenMidnightUtc = iso => Date.parse(iso + 'T00:00:00Z') - OFF;

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pick = (r, a) => a[Math.floor(r() * a.length)];
const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
function poisson(r, lam) {
  if (lam <= 0) return 0;
  if (lam > 30) return Math.max(0, Math.round(lam + Math.sqrt(lam) * gauss(r)));
  const L = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= r(); } while (p > L); return k - 1;
}
function wpick(r, items, wf) { const ws = items.map(wf), tot = ws.reduce((a, b) => a + b, 0); let x = r() * tot; for (let i = 0; i < items.length; i++) { x -= ws[i]; if (x <= 0) return items[i]; } return items[items.length - 1]; }
const hm = (h, m) => `${String(h % 12 === 0 ? 12 : h % 12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'ص' : 'م'}`;

// ------------------------------------------------------------------ pools
const MALE = [['محمد', 'mohammed'], ['أحمد', 'ahmed'], ['علي', 'ali'], ['عبدالله', 'abdullah'], ['خالد', 'khaled'], ['عمر', 'omar'], ['يوسف', 'yousef'], ['إبراهيم', 'ibrahim'], ['حسن', 'hassan'], ['حسين', 'hussein'], ['صالح', 'saleh'], ['ناصر', 'nasser'], ['فيصل', 'faisal'], ['سامي', 'sami'], ['طارق', 'tareq'], ['مازن', 'mazen'], ['وليد', 'waleed'], ['ياسر', 'yaser'], ['نبيل', 'nabil'], ['جمال', 'jamal'], ['عادل', 'adel'], ['هشام', 'hisham'], ['رائد', 'raed'], ['بسام', 'bassam'], ['مراد', 'murad'], ['زيد', 'zaid'], ['عماد', 'imad'], ['ماجد', 'majed'], ['أنور', 'anwar'], ['منصور', 'mansour']];
const FEMALE = [['فاطمة', 'fatima'], ['عائشة', 'aisha'], ['خديجة', 'khadija'], ['مريم', 'maryam'], ['سارة', 'sara'], ['نورة', 'noura'], ['هدى', 'huda'], ['سلمى', 'salma'], ['ريم', 'reem'], ['أمل', 'amal'], ['إيمان', 'iman'], ['وفاء', 'wafa'], ['لمياء', 'lamia'], ['رحمة', 'rahma'], ['بلقيس', 'bilqis'], ['أروى', 'arwa'], ['ابتسام', 'ibtisam'], ['سمية', 'sumaya'], ['هالة', 'hala'], ['نجلاء', 'najla'], ['دعاء', 'doaa'], ['رنا', 'rana'], ['أسماء', 'asmaa'], ['زينب', 'zainab'], ['حنان', 'hanan']];
const FAMILY = ['الحميري', 'العمري', 'الشرعبي', 'المقطري', 'السقاف', 'الحداد', 'الآنسي', 'العديني', 'البعداني', 'الأهدل', 'باوزير', 'الصوفي', 'الوصابي', 'الجرادي', 'القباطي', 'الزبيدي', 'الشامي', 'المتوكل', 'النهمي', 'الكبسي', 'الشعيبي', 'الحكيمي', 'العبسي', 'الجنيد', 'الريمي', 'المخلافي', 'العزي', 'الصلوي', 'الأكوع', 'الشميري', 'غانم', 'بامطرف', 'العولقي', 'الكازمي', 'الحضرمي'];
const BLOOD = [['O+', 38], ['A+', 28], ['B+', 18], ['AB+', 5], ['O-', 4], ['A-', 3], ['B-', 3], ['AB-', 1]];
const ALLERGIES = ['البنسلين (Penicillin) - حساسية شديدة', 'السلفا (Sulfonamides)', 'الأسبرين بجرعات عالية', 'الإيبوبروفين (NSAIDs)', 'اللاتكس', 'المأكولات البحرية', 'الكودايين'];

const FACILITIES = [
  { slug: 'hakeem-fac', name: 'مستشفى الحكيم التخصصي المركزي', type: 'مستشفى', region: 'أمانة العاصمة', city: 'صنعاء', lat: 15.3694, lng: 44.191, size: 'L', focus: 'general', addr: 'شارع حدة - حي حدة', phone: '01445566', lic: 'LIC-MOH-90412', mgr: 'د. خالد السالم', mgrPhone: '0771122334' },
  { slug: 'nakheel', name: 'مستشفى النخيل التخصصي', type: 'مستشفى', region: 'أمانة العاصمة', city: 'صنعاء', lat: 15.3547, lng: 44.2067, size: 'L', focus: 'neurocardio', addr: 'شارع الستين - حي النهضة', phone: '01267788', lic: 'LIC-MOH-81530' },
  { slug: 'shifa-sanaa', name: 'مستشفى الشفاء العام', type: 'مستشفى', region: 'أمانة العاصمة', city: 'صنعاء', lat: 15.3329, lng: 44.2062, size: 'L', focus: 'general', addr: 'شارع الزبيري - وسط المدينة', phone: '01271122', lic: 'LIC-MOH-73301' },
  { slug: 'heart-center', name: 'مركز القلب الوطني', type: 'مركز تخصصي', region: 'أمانة العاصمة', city: 'صنعاء', lat: 15.3866, lng: 44.1873, size: 'M', focus: 'cardio', addr: 'شارع تعز - حي السبعين', phone: '01508899', lic: 'LIC-MOH-64210' },
  { slug: 'amal-aden', name: 'مستشفى الأمل العام', type: 'مستشفى', region: 'عدن', city: 'عدن', lat: 12.7855, lng: 45.0187, size: 'L', focus: 'general', addr: 'شارع المعلا الرئيسي - حي المعلا', phone: '02234567', lic: 'LIC-MOH-55102' },
  { slug: 'nokhba-dental', name: 'مركز النخبة لطب الأسنان والعيادات', type: 'عيادة', region: 'عدن', city: 'عدن', lat: 12.8268, lng: 44.9887, size: 'S', focus: 'dental', addr: 'شارع الشيخ عثمان - حي المنصورة', phone: '02351122', lic: 'LIC-MOH-77219' },
  { slug: 'salam-aden', name: 'مستشفى السلام للأمومة والطفولة', type: 'مستشفى', region: 'عدن', city: 'عدن', lat: 12.8, lng: 45.03, size: 'M', focus: 'maternity', addr: 'شارع خور مكسر - حي خور مكسر', phone: '02245566', lic: 'LIC-MOH-55871' },
  { slug: 'saba-taiz', name: 'مستشفى سبأ العام', type: 'مستشفى', region: 'تعز', city: 'تعز', lat: 13.5789, lng: 44.0219, size: 'L', focus: 'general', addr: 'شارع جمال - وسط المدينة', phone: '04211122', lic: 'LIC-MOH-42090' },
  { slug: 'nour-taiz', name: 'مستشفى النور للأطفال', type: 'مستشفى', region: 'تعز', city: 'تعز', lat: 13.5616, lng: 44.0348, size: 'M', focus: 'peds', addr: 'حي المسبح - تعز', phone: '04233344', lic: 'LIC-MOH-42655' },
  { slug: 'rahma-taiz', name: 'مركز الرحمة الصحي', type: 'مركز صحي', region: 'تعز', city: 'التربة', lat: 13.2514, lng: 44.0472, size: 'S', focus: 'primary', addr: 'الشارع العام - التربة', phone: '04455566', lic: 'LIC-MOH-42777' },
  { slug: 'tihama-hodeidah', name: 'مستشفى تهامة العام', type: 'مستشفى', region: 'الحديدة', city: 'الحديدة', lat: 14.7978, lng: 42.9545, size: 'L', focus: 'general', addr: 'شارع صنعاء - حي الميناء', phone: '03200011', lic: 'LIC-MOH-31008' },
  { slug: 'baraka-hodeidah', name: 'مركز البركة الصحي', type: 'مركز صحي', region: 'الحديدة', city: 'الزيدية', lat: 14.19, lng: 43.3, size: 'S', focus: 'primary', addr: 'الشارع الرئيسي - الزيدية', phone: '03211122', lic: 'LIC-MOH-31144' },
  { slug: 'hadramout-gen', name: 'مستشفى حضرموت التخصصي', type: 'مستشفى', region: 'حضرموت', city: 'المكلا', lat: 14.5425, lng: 49.1242, size: 'L', focus: 'general', addr: 'شارع الكورنيش - المكلا', phone: '05302233', lic: 'LIC-MOH-21400' },
  { slug: 'onco-seiyun', name: 'مركز الأمل للأورام', type: 'مركز تخصصي', region: 'حضرموت', city: 'سيئون', lat: 15.9439, lng: 48.7869, size: 'M', focus: 'onc', addr: 'شارع المطار - سيئون', phone: '05405566', lic: 'LIC-MOH-21933' },
  { slug: 'waha-ibb', name: 'مستشفى الواحة', type: 'مستشفى', region: 'إب', city: 'إب', lat: 13.9759, lng: 44.1709, size: 'L', focus: 'general', addr: 'شارع المطار - إب', phone: '04402233', lic: 'LIC-MOH-11720' },
  { slug: 'marib-gen', name: 'مستشفى مأرب العام', type: 'مستشفى', region: 'مأرب', city: 'مأرب', lat: 15.4543, lng: 45.3257, size: 'M', focus: 'general', addr: 'شارع الجامعة - مأرب', phone: '06302020', lic: 'LIC-MOH-10188' },
  { slug: 'dhamar-gen', name: 'مستشفى ذمار الحديث', type: 'مستشفى', region: 'ذمار', city: 'ذمار', lat: 14.5427, lng: 44.4051, size: 'M', focus: 'general', addr: 'شارع صنعاء - ذمار', phone: '06502020', lic: 'LIC-MOH-12740' },
  { slug: 'hajjah-gen', name: 'مستشفى حجة العام', type: 'مستشفى', region: 'حجة', city: 'حجة', lat: 15.6915, lng: 43.6032, size: 'M', focus: 'general', addr: 'الشارع العام - حجة', phone: '07202020', lic: 'LIC-MOH-14030' },
  { slug: 'andalus-lahj', name: 'مركز الأندلس الصحي', type: 'مركز صحي', region: 'لحج', city: 'الحوطة', lat: 13.0583, lng: 44.8833, size: 'S', focus: 'primary', addr: 'شارع المدينة - الحوطة', phone: '02502020', lic: 'LIC-MOH-15210' },
  { slug: 'abyan-gen', name: 'مستشفى زنجبار العام', type: 'مستشفى', region: 'أبين', city: 'زنجبار', lat: 13.1286, lng: 45.3817, size: 'M', focus: 'general', addr: 'شارع الكورنيش - زنجبار', phone: '02602020', lic: 'LIC-MOH-16088' }
];
const SIZE = { L: { patients: 150, doctors: 14, base: 40, recep: 3, lab: 2, pharm: 2 }, M: { patients: 100, doctors: 10, base: 26, recep: 2, lab: 1, pharm: 1 }, S: { patients: 70, doctors: 6, base: 14, recep: 1, lab: 1, pharm: 1 } };
const FOCUS_SPECS = {
  general: ['باطنية', 'قلب', 'أطفال', 'نساء وولادة', 'جراحة عامة', 'عظام', 'طوارئ', 'أعصاب', 'عيون', 'أنف وأذن وحنجرة', 'جلدية', 'مسالك بولية', 'طب أسنان', 'طب نفسي'],
  neurocardio: ['أعصاب', 'قلب', 'باطنية', 'طوارئ', 'طب نفسي', 'عظام', 'أطفال', 'جراحة عامة', 'عيون', 'جلدية', 'نساء وولادة', 'طب أسنان', 'مسالك بولية', 'أنف وأذن وحنجرة'],
  cardio: ['قلب', 'باطنية', 'طوارئ', 'أعصاب', 'قلب', 'جراحة عامة', 'طب عام', 'باطنية', 'أطفال', 'طب عام'],
  dental: ['طب أسنان', 'طب أسنان', 'طب عام', 'جلدية', 'طب أسنان', 'باطنية'],
  maternity: ['نساء وولادة', 'أطفال', 'نساء وولادة', 'أطفال', 'باطنية', 'طوارئ', 'جراحة عامة', 'طب عام', 'نساء وولادة', 'أطفال'],
  peds: ['أطفال', 'أطفال', 'باطنية', 'طوارئ', 'أنف وأذن وحنجرة', 'أطفال', 'جلدية', 'عيون', 'طب عام', 'أطفال'],
  primary: ['طب عام', 'أطفال', 'نساء وولادة', 'باطنية', 'طب أسنان', 'طب عام'],
  onc: ['أورام', 'باطنية', 'أورام', 'جراحة عامة', 'طب نفسي', 'طب عام', 'طوارئ', 'أطفال', 'أورام', 'عظام']
};
const DEPT = { 'باطنية': 'الباطنية', 'قلب': 'القلب', 'أطفال': 'الأطفال', 'نساء وولادة': 'النساء والولادة', 'جراحة عامة': 'الجراحة العامة', 'عظام': 'العظام', 'أعصاب': 'الأعصاب', 'طب نفسي': 'الطب النفسي', 'جلدية': 'الجلدية', 'أنف وأذن وحنجرة': 'الأنف والأذن والحنجرة', 'عيون': 'العيون', 'مسالك بولية': 'المسالك البولية', 'طب أسنان': 'طب وجراحة الأسنان', 'طوارئ': 'الطوارئ والإسعاف', 'أورام': 'الأورام', 'طب عام': 'الطب العام' };

const DX = {
  'باطنية': [['متابعة السكري وضبط مستوى السكر', 'ضبط جرعة الميتفورمين وتعديل النظام الغذائي'], ['متابعة ارتفاع ضغط الدم', 'الاستمرار على الخافض مع قياس الضغط المنزلي'], ['التهاب المعدة والقرحة الهضمية', 'مثبط مضخة البروتون لمدة 8 أسابيع'], ['فقر الدم بعوز الحديد', 'مكمل حديد ومتابعة الهيموجلوبين'], ['التهاب المسالك البولية', 'مضاد حيوي حسب المزرعة'], ['ألم أسفل الظهر الميكانيكي', 'مسكن ومعالجة طبيعية']],
  'قلب': [['متابعة مرض الشريان التاجي', 'أسبرين وستاتين وتعديل نمط الحياة'], ['قصور القلب المزمن', 'مدر وحاصر بيتا مع تقييد السوائل'], ['عدم انتظام ضربات القلب', 'تخطيط قلب ومتابعة السيولة'], ['ارتفاع ضغط الدم غير المنضبط', 'إضافة خافض ضغط ثانٍ']],
  'أطفال': [['التهاب الحلق واللوزتين', 'مضاد حيوي وخافض حرارة'], ['سوء تغذية خفيف', 'مكملات غذائية وخطة تغذية'], ['تطعيمات دورية', 'إعطاء الجرعة المقررة'], ['التهاب الأذن الوسطى', 'مضاد حيوي ومسكن'], ['فقر الدم عند الأطفال', 'مكمل حديد']],
  'نساء وولادة': [['متابعة حمل (الثلث الثاني)', 'حمض الفوليك وحديد وفحص دوري'], ['متابعة حمل (الثلث الثالث)', 'متابعة نبض الجنين وضغط الأم'], ['اضطراب الدورة الشهرية', 'فحوص هرمونية ومتابعة'], ['التهاب مهبلي', 'علاج موضعي'], ['فقر دم الحمل', 'حديد وحمض الفوليك']],
  'جراحة عامة': [['فتق إربي', 'تقييم لإصلاح جراحي'], ['التهاب الزائدة الدودية الحاد', 'تحويل لعملية جراحية'], ['خراج جلدي', 'شق وتصريف ومضاد حيوي'], ['حصوات المرارة', 'تقييم جراحي مجدول']],
  'عظام': [['كسر في عظم الساعد', 'تجبير ومتابعة بالأشعة'], ['خشونة مفصل الركبة', 'مسكن ومعالجة طبيعية'], ['التواء الكاحل', 'رباط ضاغط وراحة'], ['ألم أسفل الظهر', 'مرخي عضلات ومعالجة طبيعية']],
  'أعصاب': [['الصداع النصفي', 'علاج وقائي وتجنب المحفزات'], ['الصرع - متابعة', 'تعديل جرعة مضاد الصرع'], ['اعتلال الأعصاب الطرفية السكري', 'فيتامين B وضبط السكر'], ['دوار محيطي', 'علاج وتمارين توازن']],
  'طب نفسي': [['اضطراب القلق العام', 'علاج دوائي وجلسات سلوكية'], ['اكتئاب متوسط', 'مضاد اكتئاب ومتابعة أسبوعية'], ['اضطراب النوم', 'نظافة نوم وعلاج مؤقت']],
  'جلدية': [['التهاب الجلد التأتبي', 'مرطب وستيرويد موضعي'], ['حب الشباب', 'علاج موضعي'], ['فطريات جلدية', 'مضاد فطري موضعي'], ['جرب (سكابيوس)', 'معالجة وتطهير المخالطين']],
  'أنف وأذن وحنجرة': [['التهاب الجيوب الأنفية', 'غسول أنفي ومضاد حيوي'], ['التهاب اللوزتين المتكرر', 'تقييم لاستئصال اللوزتين'], ['طنين الأذن', 'فحص سمع ومتابعة']],
  'عيون': [['التهاب الملتحمة', 'قطرة مضاد حيوي'], ['ضعف النظر', 'قياس النظر ونظارة طبية'], ['جفاف العين', 'دموع صناعية']],
  'مسالك بولية': [['حصى الكلى', 'مسكن وسوائل وتقييم تفتيت'], ['تضخم البروستات الحميد', 'حاصر ألفا ومتابعة'], ['التهاب المسالك البولية', 'مضاد حيوي']],
  'طب أسنان': [['تسوس عميق', 'حشوة علاجية'], ['التهاب اللثة', 'تنظيف وتعقيم'], ['خراج سني', 'تصريف ومضاد حيوي']],
  'طوارئ': [['إصابة رضية بسيطة', 'تضميد ومسكن'], ['ألم صدر - استبعاد قلبي', 'تخطيط قلب وأنزيمات'], ['جروح قطعية', 'تنظيف وخياطة وحقنة كزاز'], ['حروق سطحية', 'تضميد وعلاج موضعي']],
  'أورام': [['متابعة سرطان الثدي بعد العلاج', 'فحوص دورية وعلاج هرموني'], ['جلسة علاج كيميائي', 'بروتوكول مجدول ودعم'], ['متابعة أورام الدم', 'تحاليل دورية']],
  'طب عام': [['إرهاق وصداع', 'راحة وسوائل وفحوص أساسية'], ['ألم عضلي', 'مسكن'], ['التهاب مفاصل', 'مضاد التهاب'], ['ارتفاع ضغط الدم', 'خافض ضغط']]
};
const SYN_DX = {
  resp: [['التهاب الجهاز التنفسي العلوي', 'خافض حرارة ومضاد احتقان وسوائل'], ['التهاب رئوي', 'مضاد حيوي وراحة ومتابعة'], ['نوبة ربو', 'موسع قصبات وستيرويد'], ['التهاب الشعب الهوائية الحاد', 'معالجة عرضية وسوائل'], ['سعال وضيق نفس', 'تقييم وعلاج عرضي']],
  gi: [['إسهال مائي حاد', 'محلول معالجة الجفاف ومكمل زنك'], ['التهاب معدة وأمعاء حاد', 'سوائل وتعويض الأملاح'], ['اشتباه كوليرا', 'عزل وتعويض سوائل وإبلاغ فريق الترصد'], ['تسمم غذائي', 'سوائل ومراقبة'], ['قيء وإسهال مع جفاف', 'سوائل وريدية']],
  fever: [['حمّى غير مفسّرة', 'فحوص دم وخافض حرارة'], ['اشتباه ملاريا', 'فحص شريحة ملاريا وعلاج'], ['اشتباه حمى الضنك', 'سوائل ومراقبة الصفائح'], ['حمى التيفوئيد المشتبهة', 'مزرعة دم ومضاد حيوي']]
};
const SYN_P = { resp: 0.13, gi: 0.09, fever: 0.08 };
const OUTBREAK = { gi: { 'تعز': 3.0, 'الحديدة': 2.4 }, fever: { 'الحديدة': 3.2, 'حجة': 2.0 }, resp: { 'عدن': 2.8 } };
const RAMP = { 5: 0.35, 4: 0.65, 3: 1, 2: 1, 1: 1, 0: 1 }; // days before today -> share of the full outbreak effect

const COND = [
  { name: 'السكري من النوع الثاني', spec: 'باطنية', min: 30, w: 10, meds: [['Metformin 850mg', 'مرتين يوميًا', '3 أشهر']], labs: ['hba1c', 'glucose'] },
  { name: 'ارتفاع ضغط الدم', spec: 'باطنية', min: 30, w: 12, meds: [['Amlodipine 5mg', 'قرص صباحًا', 'مستمر'], ['Lisinopril 10mg', 'قرص يوميًا', 'مستمر']], labs: ['creat'] },
  { name: 'مرض الشريان التاجي', spec: 'قلب', min: 45, w: 4, meds: [['Aspirin 81mg', 'قرص يوميًا', 'مستمر'], ['Atorvastatin 20mg', 'قرص مساءً', 'مستمر']], labs: ['ldl'] },
  { name: 'قصور القلب المزمن', spec: 'قلب', min: 50, w: 2, meds: [['Furosemide 40mg', 'قرص صباحًا', 'مستمر'], ['Bisoprolol 5mg', 'قرص يوميًا', 'مستمر']], labs: ['creat', 'k'] },
  { name: 'رجفان أذيني', spec: 'قلب', min: 55, w: 1.5, meds: [['Warfarin 5mg', 'قرص مساءً', 'مستمر']], labs: ['inr'] },
  { name: 'الربو القصبي', spec: 'باطنية', min: 3, w: 6, meds: [['Salbutamol Inhaler', 'عند اللزوم', 'مستمر'], ['Budesonide Inhaler', 'مرتين يوميًا', 'مستمر']], labs: [] },
  { name: 'فقر الدم المنجلي', spec: 'باطنية', min: 2, w: 2, meds: [['Folic Acid 5mg', 'قرص يوميًا', 'مستمر'], ['Hydroxyurea 500mg', 'قرص يوميًا', 'مستمر']], labs: ['hb'] },
  { name: 'فقر الدم بعوز الحديد', spec: 'باطنية', min: 5, w: 5, meds: [['Ferrous Sulfate 200mg', 'قرص مرتين يوميًا', '3 أشهر']], labs: ['hb'] },
  { name: 'القصور الكلوي المزمن', spec: 'باطنية', min: 40, w: 2, meds: [['Calcium Carbonate 500mg', 'مع الوجبات', 'مستمر']], labs: ['creat', 'k'] },
  { name: 'التهاب الكبد الوبائي B', spec: 'باطنية', min: 18, w: 2, meds: [['Tenofovir 300mg', 'قرص يوميًا', 'مستمر']], labs: ['alt'] },
  { name: 'السل الرئوي (تحت العلاج)', spec: 'باطنية', min: 15, w: 1.2, meds: [['Rifampicin/Isoniazid (RHZE)', 'قرص صباحًا', '6 أشهر']], labs: ['alt'] },
  { name: 'الصرع', spec: 'أعصاب', min: 5, w: 2, meds: [['Carbamazepine 200mg', 'مرتين يوميًا', 'مستمر']], labs: [] },
  { name: 'قصور الغدة الدرقية', spec: 'باطنية', min: 25, w: 3, meds: [['Levothyroxine 100mcg', 'قرص صباحًا', 'مستمر']], labs: ['tsh'] },
  { name: 'قرحة المعدة', spec: 'باطنية', min: 20, w: 4, meds: [['Omeprazole 20mg', 'قرص قبل الإفطار', '8 أسابيع']], labs: [] },
  { name: 'التهاب المفاصل الروماتويدي', spec: 'عظام', min: 30, w: 2, meds: [['Diclofenac 50mg', 'مرتين يوميًا', 'عند اللزوم']], labs: [] },
  { name: 'هشاشة العظام', spec: 'عظام', min: 50, w: 2, meds: [['Calcium + Vitamin D', 'قرص يوميًا', 'مستمر']], labs: [] },
  { name: 'اضطراب القلق العام', spec: 'طب نفسي', min: 16, w: 2, meds: [['Escitalopram 10mg', 'قرص صباحًا', '6 أشهر']], labs: [] },
  { name: 'الاكتئاب', spec: 'طب نفسي', min: 16, w: 2, meds: [['Sertraline 50mg', 'قرص صباحًا', '6 أشهر']], labs: [] },
  { name: 'الصداع النصفي', spec: 'أعصاب', min: 14, w: 2.5, meds: [['Sumatriptan 50mg', 'عند النوبة', 'عند اللزوم']], labs: [] },
  { name: 'تضخم البروستات الحميد', spec: 'مسالك بولية', min: 55, w: 1.5, male: true, meds: [['Tamsulosin 0.4mg', 'قرص مساءً', 'مستمر']], labs: [] },
  { name: 'سرطان الثدي (متابعة)', spec: 'أورام', min: 35, w: 0.8, female: true, meds: [['Tamoxifen 20mg', 'قرص يوميًا', '5 سنوات']], labs: [] },
  { name: 'حصى الكلى', spec: 'مسالك بولية', min: 20, w: 1.5, meds: [], labs: ['creat'] },
  { name: 'الحمل - متابعة دورية', spec: 'نساء وولادة', min: 18, max: 42, female: true, w: 3, meds: [['Folic Acid 5mg', 'قرص يوميًا', 'مستمر'], ['Ferrous Sulfate 200mg', 'قرص يوميًا', 'حتى الولادة']], labs: ['hb'] },
  { name: 'سوء التغذية', spec: 'أطفال', min: 0, max: 12, w: 2.5, meds: [['Multivitamin Syrup', '5 مل يوميًا', '3 أشهر']], labs: ['hb'] },
  { name: 'حساسية الأنف المزمنة', spec: 'أنف وأذن وحنجرة', min: 5, w: 2, meds: [['Loratadine 10mg', 'قرص يوميًا', 'عند اللزوم']], labs: [] },
  { name: 'التهاب الجلد التأتبي', spec: 'جلدية', min: 1, w: 2, meds: [['Hydrocortisone 1% Cream', 'مرتين يوميًا', 'أسبوعان']], labs: [] }
];
const FOCUS_BOOST = { cardio: ['قلب'], onc: ['أورام'], maternity: ['نساء وولادة', 'أطفال'], peds: ['أطفال'], neurocardio: ['قلب', 'أعصاب'], dental: [] };
const L = (n, v, range, flag, crit, eff) => ({ testName: n, resultValue: v, normalRange: range, statusFlag: flag, isCritical: crit, drugEffect: eff || '-' });
const LABS = {
  hba1c: r => { const v = +(5.2 + r() * 6.5).toFixed(1); return L('HbA1c', v + '%', '4.0-5.6%', v <= 5.6 ? 'طبيعي' : v >= 10.5 ? 'حرج' : 'مرتفع', v >= 10.5, v > 6.5 ? 'ارتفاع HbA1c يستدعي مراجعة جرعة خافض السكر.' : '-'); },
  glucose: r => { const v = Math.round(70 + r() * 230); return L('Fasting Glucose', v + ' mg/dL', '70-100', v <= 100 ? 'طبيعي' : v >= 300 ? 'حرج' : 'مرتفع', v >= 300); },
  creat: r => { const v = +(0.6 + r() * 2.6).toFixed(1); return L('Creatinine', v + ' mg/dL', '0.6-1.3', v <= 1.3 ? 'طبيعي' : v >= 3 ? 'حرج' : 'مرتفع', v >= 3, v > 1.3 ? 'ارتفاع الكرياتينين يستدعي مراجعة جرعات الأدوية المطروحة كلويًا.' : '-'); },
  ldl: r => { const v = Math.round(70 + r() * 120); return L('LDL Cholesterol', v + ' mg/dL', '<100', v < 100 ? 'طبيعي' : 'مرتفع', false); },
  k: r => { const v = +(3.0 + r() * 3.4).toFixed(1); const c = v >= 6 || v <= 3.1; return L('Potassium', v + ' mmol/L', '3.5-5.1', c ? 'حرج' : v < 3.5 ? 'منخفض' : v > 5.1 ? 'مرتفع' : 'طبيعي', c); },
  inr: r => { const v = +(1.3 + r() * 3.2).toFixed(1); return L('INR', String(v), '2.0-3.0', v >= 4.5 ? 'حرج' : v >= 2 && v <= 3 ? 'ضمن الهدف' : v > 3 ? 'مرتفع' : 'منخفض', v >= 4.5, v > 3 ? 'ارتفاع INR يزيد خطر النزف مع Warfarin.' : '-'); },
  hb: r => { const v = +(5.8 + r() * 9.5).toFixed(1); return L('Hemoglobin', v + ' g/dL', '12-16', v < 7 ? 'حرج' : v < 12 ? 'منخفض' : 'طبيعي', v < 7); },
  tsh: r => { const v = +(0.1 + r() * 11).toFixed(1); return L('TSH', v + ' mIU/L', '0.4-4.0', v > 4 ? 'مرتفع' : v < 0.4 ? 'منخفض' : 'طبيعي', false, v > 4 ? 'ارتفاع TSH يشير لاحتمال مراجعة جرعة Levothyroxine.' : '-'); },
  alt: r => { const v = Math.round(15 + r() * 150); return L('ALT', v + ' U/L', '7-56', v > 56 ? 'مرتفع' : 'طبيعي', false); }
};
const IMAGING = [['أشعة سينية للصدر', 'لا توجد علامات التهاب رئوي حاد.'], ['موجات صوتية للبطن', 'الكبد والكلى بحجم طبيعي.'], ['أشعة سينية للركبة', 'تغيرات خشونة بسيطة.'], ['تخطيط صدى القلب', 'وظيفة البطين الأيسر ضمن الحدود.']];
const ROLE_TITLE = { doctor: 'الطبيب', lab: 'المختبر', pharmacist: 'الصيدلي', reception: 'موظف الاستقبال', hospital_manager: 'إدارة المنشأة', moh_admin: 'وزارة الصحة العامة والسكان', emergency: 'حالة الطوارئ' };
const DEFAULT_PASSWORD = 'Hakeem@2026';
const stripSpec = s => String(s).replace(/^(طبيب|طب)\s+/, '');

// ------------------------------------------------------------------ patients
function makePatient(r, f, n, doctors, fnum, state) {
  const sz = SIZE[f.size];
  let age = (() => {
    if (f.focus === 'peds') return Math.floor(r() * 15);
    if (f.focus === 'maternity') return r() < 0.45 ? Math.floor(r() * 10) : 18 + Math.floor(r() * 25);
    if (f.focus === 'onc') return 35 + Math.floor(r() * 45);
    const x = r(); return x < 0.12 ? Math.floor(r() * 14) : x < 0.25 ? 14 + Math.floor(r() * 20) : x < 0.8 ? 30 + Math.floor(r() * 30) : 60 + Math.floor(r() * 25);
  })();
  const female = f.focus === 'maternity' && age >= 18 ? true : r() < 0.5;
  const first = pick(r, female ? FEMALE : MALE)[0], father = pick(r, MALE)[0], fam = pick(r, FAMILY);
  const boost = FOCUS_BOOST[f.focus] || [];
  const pool = COND.filter(c => age >= c.min && (c.max === undefined || age <= c.max) && (!c.female || (female && age >= 14)) && (!c.male || !female));
  const nc = age < 14 ? (r() < 0.35 ? 1 : 0) : age < 30 ? (r() < 0.4 ? 1 : 0) : age < 55 ? Math.floor(r() * 3) : 1 + Math.floor(r() * 3);
  const conds = [];
  for (let i = 0; i < nc && pool.length; i++) {
    const c = wpick(r, pool.filter(x => !conds.includes(x)), x => x.w * (boost.includes(x.spec) ? 3 : 1));
    if (c) conds.push(c);
  }
  const allergies = r() < 0.18 ? Array.from(new Set([pick(r, ALLERGIES), r() < 0.25 ? pick(r, ALLERGIES) : null].filter(Boolean))) : [];
  const spec = conds.length ? conds[0].spec : (age < 14 ? 'أطفال' : 'باطنية');
  const cap = Math.ceil(sz.patients / doctors.length * 1.8), load = d => state.load[d.email] || 0;
  let cand = doctors.filter(d => stripSpec(d.specialty) === spec && load(d) < cap);
  if (!cand.length) cand = doctors.filter(d => load(d) < cap);
  const doc = pick(r, cand.length ? cand : doctors); state.load[doc.email] = load(doc) + 1;
  const id = `PAT-${fnum}-${n + 1}`;
  const doc0 = {
    id, fileNo: `MRN-2026-${String(fnum).padStart(2, '0')}${String(n + 1).padStart(3, '0')}`, nationalId: nid(r, state), name: `${first} ${father} ${fam}`,
    age, gender: female ? 'أنثى' : 'ذكر', phone: '07' + pick(r, ['1', '3', '7', '7', '8']) + String(Math.floor(r() * 1e7)).padStart(7, '0'),
    bloodType: wpick(r, BLOOD, b => b[1])[0], currentVisitId: '-', lastVisitDateTime: '-', allergies, chronicDiseases: conds.map(c => c.name),
    pastPsychMeds: 'لا يوجد أدوية نفسية سابقة', visits: [], medications: [], labResults: [], imaging: [], dentalNotes: [], psychNotes: [],
    assignedDoctorEmail: doc.email, facilityName: f.name
  };
  conds.forEach(c => c.meds.forEach(m => doc0.medications.push({ id: 'M-' + (++state.m), name: m[0], dosage: m[1], duration: m[2], doctor: doc.name, status: r() < 0.82 ? 'تم الصرف' : 'بانتظار الصرف' })));
  const labKeys = Array.from(new Set(conds.flatMap(c => c.labs)));
  labKeys.forEach(k => {
    const cnt = r() < 0.4 ? 2 : 1;
    for (let i = 0; i < cnt; i++) {
      const x = LABS[k](r), days = 3 + Math.floor(r() * 80);
      doc0.labResults.push(Object.assign(x, { id: 'L-' + (++state.l), date: addDays(todayIso(), -days), labName: f.labUnit, approved: true, version: 1, lastModifiedAt: `قبل ${days} يوم` }));
    }
  });
  if (r() < 0.12) { const im = pick(r, IMAGING); doc0.imaging.push({ id: 'I-' + (++state.i), title: im[0], date: addDays(todayIso(), -(10 + Math.floor(r() * 80))), report: im[1] }); }
  return { doc: doc0, conds };
}
function nid(r, state) { let v; do { v = '1' + String(Math.floor(r() * 1e10)).padStart(10, '0'); } while (state.nids.has(v)); state.nids.add(v); return v; }

// ------------------------------------------------------------------ visits
function makeVisit(r, f, p, doctor, dx, iso, vseq) {
  const today = iso === todayIso(), h = 8 + Math.floor(r() * 7), m = Math.floor(r() * 60);
  return { visitId: `VST-${iso.slice(0, 4)}-${String(f.num).padStart(2, '0')}${String(vseq).padStart(5, '0')}`, date: iso, time: hm(h, m), doctor: doctor.name, hospital: f.name, diagnosis: dx[0], treatment: dx[1], notes: pick(r, ['حالة مستقرة سريريًا.', 'الالتزام الدوائي جيد.', 'يُنصح بمراجعة بعد أسبوع.', 'تم شرح الخطة العلاجية للمريض.', 'لا توجد أعراض إنذار حالياً.']), isToday: today, versions: [], _ts: yemenMidnightUtc(iso) + (h * 60 + m) * 60000 };
}
/** Generates one day of visits (and usage events) for a facility, appending to the patients' documents. */
function generateDay(r, db, f, docs, doctors, iso, ctx) {
  const sz = SIZE[f.size], dow = dowOf(iso), dayFactor = dow === 5 ? 0.3 : dow === 4 ? 0.7 : 1;
  const base = sz.base * dayFactor, ago = Math.round((Date.parse(todayIso() + 'T00:00:00Z') - Date.parse(iso + 'T00:00:00Z')) / 864e5);
  const ramp = RAMP[ago] || 0;
  const kids = f.focus === 'peds' || f.focus === 'maternity' ? 1.35 : 1, hot = ['الحديدة', 'حجة'].includes(f.region) ? 1.5 : 1;
  const eligible = doctors.filter(d => ['باطنية', 'أطفال', 'طوارئ', 'طب عام'].includes(stripSpec(d.specialty)));
  const out = [];
  const add = (p, doctor, dx) => {
    const v = makeVisit(r, f, p.doc, doctor, dx, iso, ++ctx.v[f.num]);
    p.doc.visits.unshift(v); p.dirty = true; out.push(v);
    if (!p.doc.currentVisitId || p.doc.currentVisitId === '-' || iso >= (p.last || '')) { p.doc.currentVisitId = v.visitId; p.doc.lastVisitDateTime = `${fmtDate(v._ts)} - ${v.time}`; p.last = iso; }
  };
  ['resp', 'gi', 'fever'].forEach(s => {
    const mult = 1 + (((OUTBREAK[s] || {})[f.region] || 1) - 1) * ramp;
    const n = poisson(r, base * SYN_P[s] * (s === 'fever' ? hot : s === 'resp' ? kids : kids) * mult);
    for (let i = 0; i < n; i++) {
      const p = pick(r, docs), pool = p.doc.age < 14 ? doctors.filter(d => stripSpec(d.specialty) === 'أطفال') : eligible;
      add(p, pick(r, pool.length ? pool : doctors), pick(r, SYN_DX[s]));
    }
  });
  const nOther = poisson(r, base * (1 - 0.28));
  for (let i = 0; i < nOther; i++) {
    const doctor = pick(r, doctors), mine = docs.filter(d => d.doc.assignedDoctorEmail === doctor.email);
    const p = mine.length && r() < 0.7 ? pick(r, mine) : pick(r, docs);
    add(p, doctor, pick(r, DX[stripSpec(doctor.specialty)] || DX['طب عام']));
  }
  const ts0 = yemenMidnightUtc(iso) + 9 * 3600e3, ins = db.prepare('INSERT INTO events(ts,facility_id,type,user_email) VALUES(?,?,?,NULL)');
  const sc = sz.base / 25;
  [['errorsPrevented', 0.25], ['overrides', 0.04], ['duplicatesAvoided', 0.5], ['referrals', 0.12], ['voiceNotes', 0.3]].forEach(([t, lam]) => { const k = poisson(r, lam * sc * dayFactor); for (let i = 0; i < k; i++) ins.run(ts0 + Math.floor(r() * 6 * 3600e3), f.id, t); });
  return out.length;
}

// ------------------------------------------------------------------ main seed
function seedAll(db, opts = {}) {
  const log = opts.log || (() => {});
  const r = rng(20261127), state = { nids: new Set(), m: 0, l: 0, i: 0, load: {} }, ctx = { v: {} };
  const defHash = hashPassword(DEFAULT_PASSWORD);
  const demo = { moh_admin: ['admin@moh.gov.ye', 'MohAdmin@2026'], hospital_manager: ['manager@hakeem-fac.ye', 'FacManager@2026'], reception: ['noura.rec@hakeem-fac.ye', 'Reception@2026'], doctor: ['dr.ahmed@hakeem-fac.ye', 'Doctor@2026'], lab: ['mazen.lab@hakeem-fac.ye', 'LabTech@2026'], pharmacist: ['reem.pharm@hakeem-fac.ye', 'Pharm@2026'], emergency: ['emergency.responder@hakeem-fac.ye', 'Emergency@2026'] };
  const demoHash = {}; Object.keys(demo).forEach(k => { demoHash[k] = hashPassword(demo[k][1]); });
  const csv = ['email,role,facility,name,unit,password'];
  const today = todayIso(), DAYS = 45;
  const now = Date.now();

  tx(db, () => {
    const insF = db.prepare('INSERT INTO facilities(id,name,type,license_no,status,reg_date,country,region,city,address,phone,email,manager_name,manager_title,manager_phone,manager_email,lat,lng,daily_capacity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const insU = db.prepare('INSERT INTO users(facility_id,email,pass_hash,role_id,name,unit,employee_no,specialty,dept,permissions,active,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?)');
    const insD = db.prepare('INSERT INTO departments(uid,facility_id,id,name,head,beds,status) VALUES(?,?,?,?,?,?,?)');
    const insMsg = db.prepare('INSERT INTO messages(id,facility_id,from_email,to_email,kind,ts,data) VALUES(?,?,?,?,?,?,?)');
    const insAcc = db.prepare('INSERT INTO access_log(ts,user_email,name,role,facility_id,patient_id,kind) VALUES(?,?,?,?,?,?,?)');
    const insEm = db.prepare('INSERT INTO emergency_log(ts,user_email,user_name,facility_id,facility_name,patient_id,patient_name,date_text,time_text,reason,device) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const insAud = db.prepare('INSERT INTO audit_logs(facility_id,ts,ts_text,actor,actor_email,role,role_id,action,target,old_val,new_val) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const addUser = (fid, email, pw, role, name, unit, empNo, spec, dept, f) => {
      insU.run(nz(fid), email, pw || defHash, role, name, nz(unit), nz(empNo), nz(spec), nz(dept), `صلاحيات ${spec || ROLE_TITLE[role]} ضمن RBAC المعتمد للمنشأة`, now);
      csv.push([email, role, f ? f.name : 'وزارة الصحة العامة والسكان', name, unit || '', pw === undefined || pw === defHash ? DEFAULT_PASSWORD : (Object.values(demo).find(d => d[0] === email) || [])[1] || DEFAULT_PASSWORD].map(x => `"${String(x).replace(/"/g, '""')}"`).join(','));
    };

    // Ministry users
    addUser(null, demo.moh_admin[0], demoHash.moh_admin, 'moh_admin', 'م. طارق العبدالله', 'الإدارة العامة للصحة الرقمية', 'MOH-001', 'إدارة', 'الصحة الرقمية');
    addUser(null, 'moh.analyst@moh.gov.ye', null, 'moh_admin', 'د. سمية الجرادي', 'مركز الترصد الوبائي', 'MOH-002', 'إدارة', 'الترصد الوبائي');
    addUser(null, 'moh.audit@moh.gov.ye', null, 'moh_admin', 'أ. ماجد العزي', 'الحوكمة والامتثال', 'MOH-003', 'إدارة', 'الحوكمة');

    const allDocs = []; // [{fid, patients:[...]}]
    FACILITIES.forEach((f, idx) => {
      f.num = idx + 1; f.id = 'FAC-' + f.num; ctx.v[f.num] = 0;
      const sz = SIZE[f.size], short = f.name.replace(/^(مستشفى|مركز)\s+/, '');
      f.labUnit = idx === 0 ? 'المختبر المركزي الموحد' : 'مختبر ' + short;
      f.pharmUnit = idx === 0 ? 'الصيدلية المركزية' : 'صيدلية ' + short;
      f.recUnit = idx === 0 ? 'مكتب الاستقبال - مستشفى الحكيم' : 'استقبال ' + short;
      const mgrName = f.mgr || 'د. ' + pick(r, MALE)[0] + ' ' + pick(r, FAMILY);
      const regDate = addDays(today, -(400 + Math.floor(r() * 900)));
      insF.run(f.id, f.name, f.type, f.lic, 'نشطة', regDate, 'اليمن', f.region, f.city, f.addr, f.phone, `info@${f.slug}.ye`, mgrName, 'إدارة المنشأة التنفيذي', f.mgrPhone || '07' + pick(r, ['1', '3', '7']) + String(Math.floor(r() * 1e7)).padStart(7, '0'), `manager@${f.slug}.ye`, f.lat, f.lng, Math.round(sz.base * 1.5));

      // staff
      addUser(f.id, `manager@${f.slug}.ye`, idx === 0 ? demoHash.hospital_manager : null, 'hospital_manager', mgrName, null, 'MGR-' + f.num, 'إدارة المنشأة', 'الإدارة', f);
      const specs = (idx === 0 ? ['باطنية', 'طب أسنان', 'طب نفسي', 'قلب', 'أطفال', 'نساء وولادة', 'جراحة عامة', 'عظام', 'طوارئ', 'أعصاب', 'عيون', 'أنف وأذن وحنجرة', 'جلدية', 'مسالك بولية'] : FOCUS_SPECS[f.focus]).slice(0, sz.doctors);
      const named = idx === 0 ? [['أحمد', 'المنصور', 'ahmed', 'dr.ahmed@hakeem-fac.ye', true], ['سلمى', 'العديني', 'salma'], ['فيصل', 'الشرعبي', 'faisal'], ['سامي', 'الحداد', 'sami'], ['هالة', 'الآنسي', 'hala']] : [];
      const doctors = [];
      specs.forEach((sp, i) => {
        const nm = named[i], g = nm ? null : (r() < 0.55 ? MALE : FEMALE), p = nm ? null : pick(r, g);
        const first = nm ? nm[0] : p[0], lat = nm ? nm[2] : p[1], fam = nm ? nm[1] : pick(r, FAMILY);
        const email = nm && nm[3] ? nm[3] : `dr.${lat}${i + 1}@${f.slug}.ye`;
        const d = { name: `د. ${first} ${fam}`, email, specialty: 'طبيب ' + sp, dept: DEPT[sp] };
        doctors.push(d);
        addUser(f.id, email, nm && nm[4] ? demoHash.doctor : null, 'doctor', d.name, null, `DOC-${f.num}${String(1001 + i)}`, d.specialty, d.dept, f);
      });
      const staffOf = (role, count, prefix, unit, label, demoNames) => {
        const arrOut = [];
        for (let i = 0; i < count; i++) {
          const dn = idx === 0 && demoNames && demoNames[i];
          const g = role === 'reception' || role === 'pharmacist' ? FEMALE : MALE, p = pick(r, g);
          const nm = dn ? dn.name : `${role === 'pharmacist' ? 'د.' : 'أ.'} ${p[0]} ${pick(r, FAMILY)}`;
          const email = dn ? dn.email : `${prefix}${i + 1}@${f.slug}.ye`;
          addUser(f.id, email, dn ? demoHash[role] : null, role, nm, unit + (count > 1 && i > 0 ? ' ' + (i + 1) : ''), `${prefix.toUpperCase()}-${f.num}${100 + i}`, label, label, f);
          arrOut.push({ name: nm, email });
        }
        return arrOut;
      };
      const recs = staffOf('reception', sz.recep, 'reception', f.recUnit, 'موظف استقبال', [{ name: 'أ. نورة المقطري', email: demo.reception[0] }]);
      const labs = staffOf('lab', sz.lab, 'lab', f.labUnit, 'فني مختبر', [{ name: 'أ. مازن البعداني', email: demo.lab[0] }]);
      const pharms = staffOf('pharmacist', sz.pharm, 'pharm', f.pharmUnit, 'صيدلي', [{ name: 'د. ريم الأهدل', email: demo.pharmacist[0] }]);
      if (f.type === 'مستشفى') addUser(f.id, idx === 0 ? demo.emergency[0] : `er@${f.slug}.ye`, idx === 0 ? demoHash.emergency : null, 'emergency', idx === 0 ? 'د. أحمد محمد' : 'د. ' + pick(r, MALE)[0] + ' ' + pick(r, FAMILY), 'قسم الطوارئ والإسعاف', 'ER-' + f.num, 'طوارئ', 'الطوارئ', f);
      f.doctors = doctors; f.labs = labs; f.pharms = pharms; f.recs = recs;

      // departments
      const deptSpecs = Array.from(new Set(specs));
      deptSpecs.forEach((sp, i) => { const head = doctors.find(d => stripSpec(d.specialty) === sp); insD.run(`${f.id}:DEP-${i + 1}`, f.id, `DEP-${i + 1}`, DEPT[sp], head.name, 4 + Math.floor(r() * 16), 'نشط'); });
      insD.run(`${f.id}:DEP-${deptSpecs.length + 1}`, f.id, `DEP-${deptSpecs.length + 1}`, 'المختبر المركزي', labs[0].name, 3 + Math.floor(r() * 4), 'نشط');
      insD.run(`${f.id}:DEP-${deptSpecs.length + 2}`, f.id, `DEP-${deptSpecs.length + 2}`, 'الصيدلية الإكلينيكية', pharms[0].name, 3, 'نشط');

      // patients
      const pts = [];
      for (let n = 0; n < sz.patients; n++) pts.push(makePatient(r, f, n, doctors, f.num, state));
      if (idx === 0) { // flagship demo patient
        const d0 = pts[0].doc, ahmed = doctors[0];
        Object.assign(d0, { name: 'محمد علي الحميري', age: 54, gender: 'ذكر', bloodType: 'O+', allergies: ['البنسلين (Penicillin) - حساسية شديدة', 'الأسبرين بجرعات عالية'], chronicDiseases: ['السكري من النوع الثاني', 'ارتفاع ضغط الدم', 'رجفان أذيني'], assignedDoctorEmail: ahmed.email });
        d0.medications = [{ id: 'M-1', name: 'Warfarin 5mg', dosage: 'قرص مساءً', duration: 'مستمر', doctor: ahmed.name, status: 'تم الصرف' }, { id: 'M-2', name: 'Metformin 850mg', dosage: 'مرتين يوميًا', duration: '3 أشهر', doctor: ahmed.name, status: 'بانتظار الصرف' }, { id: 'M-3', name: 'Lisinopril 10mg', dosage: 'قرص يوميًا', duration: 'مستمر', doctor: ahmed.name, status: 'تم الصرف' }];
        d0.labResults = [Object.assign(LABS.inr(() => 0.4), { id: 'L-901', date: addDays(today, -2), labName: f.labUnit, approved: true, version: 1, lastModifiedAt: 'قبل يومين' }), Object.assign(LABS.hba1c(() => 0.55), { id: 'L-902', date: addDays(today, -6), labName: f.labUnit, approved: true, version: 1, lastModifiedAt: 'قبل 6 أيام' })];
        pts.forEach((p, i) => { if (i > 0 && i < 14) { p.doc.assignedDoctorEmail = ahmed.email; } });
      }
      const docs = pts.map(p => ({ doc: p.doc, dirty: true, last: '' }));

      // 45 days of visits
      for (let d = DAYS - 1; d >= 0; d--) generateDay(r, db, f, docs, doctors, addDays(today, -d), ctx);

      // inbox: lab orders + prescriptions (pending and answered)
      const mk = (from, fromRole, to, kind, subject, body, payload, ago, read, answered) => {
        const ts = now - ago * 3600e3, id = `MSG-${f.num}-${ts}-${Math.floor(r() * 1e4)}`;
        const data = { id, date: stamp(ts), read, fromEmail: from.email, fromName: from.name, fromRole, to: to.email, kind, subject, body, payload };
        if (answered) data.answered = true;
        insMsg.run(id, f.id, from.email, to.email, kind, ts, JSON.stringify(data));
      };
      const nMsg = f.size === 'S' ? 3 : 5;
      for (let k = 0; k < nMsg; k++) {
        const pat = pick(r, docs).doc, doc = doctors.find(d => d.email === pat.assignedDoctorEmail) || doctors[0], lab = pick(r, labs), ph = pick(r, pharms);
        const test = pick(r, ['صورة الدم الكاملة CBC', 'وظائف الكلى', 'سكر صائم', 'وظائف الكبد', 'تحليل بول']);
        const lrId = 'L-' + (++state.l), pending = k % 2 === 0;
        pat.labResults.unshift({ id: lrId, testName: test, resultValue: pending ? 'بانتظار النتيجة' : 'ضمن الحدود الطبيعية', normalRange: 'حسب المختبر', isCritical: false, statusFlag: pending ? 'قيد الفحص' : 'تمت الإجابة', date: addDays(today, 0), labName: f.labUnit, labEmail: lab.email, doctorEmail: doc.email, approved: !pending, version: 1, lastModifiedAt: 'اليوم', drugEffect: pending ? '-' : 'نتيجة من المختبر' });
        mk(doc, 'الطبيب', lab, 'lab_order', 'طلب تحليل: ' + test, 'طلب من ' + doc.name, { patientId: pat.id, patientName: pat.name, test, labResultId: lrId }, 2 + k * 3, !pending, !pending);
        if (!pending) mk(lab, 'المختبر', doc, 'lab_result', 'نتيجة تحليل: ' + test, `المريض: ${pat.name}\nالنتيجة: ضمن الحدود الطبيعية`, {}, 1 + k * 3, false, false);
        const pat2 = pick(r, docs).doc, doc2 = doctors.find(d => d.email === pat2.assignedDoctorEmail) || doctors[0], meds = pick(r, ['Amoxicillin 500mg كل 8 ساعات لمدة 5 أيام', 'Paracetamol 500mg عند اللزوم', 'ORS محلول معالجة الجفاف', 'Omeprazole 20mg قبل الإفطار', 'Metformin 850mg مرتين يوميًا']);
        const pend2 = k % 2 === 1;
        pat2.medications.unshift({ id: 'M-' + (++state.m), name: meds, dosage: '-', duration: '-', doctor: doc2.name, status: pend2 ? 'بانتظار الصرف' : 'تم الصرف' });
        mk(doc2, 'الطبيب', ph, 'prescription', 'وصفة جديدة: ' + pat2.name, '', { patientName: pat2.name, doctorName: doc2.name, meds, notes: '' }, 3 + k * 2, !pend2, !pend2);
        if (!pend2) mk(ph, 'الصيدلي', doc2, 'rx_reply', `تم الصرف — ${pat2.name}`, 'تم صرف الوصفة', {}, 2 + k * 2, false, false);
      }

      // access log (last 3 days) – normal clinical activity
      doctors.forEach(d => {
        const mine = docs.filter(x => x.doc.assignedDoctorEmail === d.email); if (!mine.length) return;
        for (let ago = 2; ago >= 0; ago--) {
          const iso = addDays(today, -ago), k = poisson(r, 6) + 2;
          for (let i = 0; i < k; i++) { const ts = yemenMidnightUtc(iso) + (8 * 3600e3 + Math.floor(r() * 7 * 3600e3)); if (ts <= now) insAcc.run(ts, d.email, d.name, 'الطبيب', f.id, pick(r, mine).doc.id, 'view'); }
        }
      });
      f.docs = docs;
      allDocs.push({ f, docs });
      // a few audit entries so every facility has history
      [['إضافة قسم في المنشأة', 'قسم جديد'], ['إنشاء حساب موظف', doctors[0].name]].forEach((a, i) => { const ts = now - (i + 1) * 5 * 3600e3; insAud.run(f.id, ts, stamp(ts), mgrName, `manager@${f.slug}.ye`, 'إدارة المنشأة', 'hospital_manager', a[0], a[1], '-', 'تم'); });
      log(`  ${f.id} ${f.name}: ${docs.length} مريض`);
    });

    // --- governance scenarios (behaviours the detector must find in the data)
    const f3 = FACILITIES[2], d3 = f3.doctors[1], pts3 = f3.docs;
    for (let i = 0; i < 22; i++) insAcc.run(now - 20 * 3600e3 + i * 20000, d3.email, d3.name, 'الطبيب', f3.id, pts3[i].doc.id, 'view'); // burst
    const f8 = FACILITIES[7], d8 = f8.doctors[2], night = yemenMidnightUtc(addDays(today, 0)) + 3 * 3600e3 + 12 * 60000;
    const nightTs = night > now ? night - 864e5 : night;
    for (let i = 0; i < 5; i++) insAcc.run(nightTs + i * 240000, d8.email, d8.name, 'الطبيب', f8.id, f8.docs[i].doc.id, 'view'); // off-hours
    // emergency usage (national break-glass look-ups, always logged)
    const erUsers = db.prepare("SELECT u.email,u.name,u.facility_id,f.name fn FROM users u JOIN facilities f ON f.id=u.facility_id WHERE u.role_id='emergency'").all();
    erUsers.forEach((u, i) => {
      const k = u.facility_id === 'FAC-11' ? 4 : 1 + (i % 2);
      for (let j = 0; j < k; j++) {
        const other = FACILITIES[(i * 3 + j + 5) % FACILITIES.length], p = pick(r, other.docs).doc, ts = now - (j + 1 + i) * 5.5 * 3600e3;
        insEm.run(ts, u.email, u.name, u.facility_id, u.fn, p.id, `${p.name} (${p.fileNo})`, fmtDate(ts), fmtTime(ts), 'Emergency Access', `Web-Terminal / Session-${1000 + Math.floor(r() * 9000)}`);
        insAcc.run(ts, u.email, u.name, 'حالة الطوارئ', u.facility_id, p.id, 'emergency');
      }
    });

    // --- persist patients (+ derived analytics rows)
    allDocs.forEach(({ f, docs }) => docs.forEach(p => { p.doc.visits.forEach(v => { delete v._ts; }); savePatient(db, f.id, p.doc, 1); }));
    setSetting(db, 'cost_err', 1000000); setSetting(db, 'cost_dup', 40000);
    setSetting(db, 'seeded_at', now); setSetting(db, 'seed_today', today);
  });
  if (opts.csvPath) { fs.mkdirSync(path.dirname(opts.csvPath), { recursive: true }); fs.writeFileSync(opts.csvPath, '\ufeff' + csv.join('\n') + '\n'); }
  return { facilities: FACILITIES.length };
}

/** Keeps the demonstration data current: generates the missing days up to today (disabled with DEMO_TOPUP=0). */
function topUp(db, log = () => {}) {
  const today = todayIso();
  const last = db.prepare('SELECT MAX(date) d FROM visits').get().d;
  if (!last || last >= today) return 0;
  const gap = Math.min(45, Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(last + 'T00:00:00Z')) / 864e5));
  const r = rng(Number(today.replace(/-/g, '')));
  const ctx = { v: {} };
  let total = 0;
  tx(db, () => {
    const facs = db.prepare('SELECT * FROM facilities WHERE deleted=0').all();
    facs.forEach(fr => {
      const def = FACILITIES.find(x => x.name === fr.name) || { size: 'M', focus: 'general' };
      const f = { id: fr.id, num: Number(fr.id.replace(/\D/g, '')) || 0, name: fr.name, region: fr.region, size: def.size, focus: def.focus };
      const docs = db.prepare('SELECT data FROM patients WHERE facility_id=?').all(fr.id).map(x => ({ doc: JSON.parse(x.data), dirty: false, last: '' }));
      const doctors = db.prepare("SELECT name,email,specialty FROM users WHERE facility_id=? AND role_id='doctor' AND active=1 AND deleted=0").all(fr.id);
      if (!docs.length || !doctors.length) return;
      ctx.v[f.num] = db.prepare('SELECT COUNT(*) c FROM visits WHERE facility_id=?').get(fr.id).c + 1000;
      for (let d = gap - 1; d >= 0; d--) total += generateDay(r, db, f, docs, doctors, addDays(today, -d), ctx);
      docs.forEach(p => { if (p.dirty) { p.doc.visits.forEach(v => { delete v._ts; }); savePatient(db, f.id, p.doc); } });
    });
    setSetting(db, 'seed_today', today);
  });
  log(`top-up: +${total} visits`);
  return total;
}

module.exports = { seedAll, topUp, FACILITIES, DEFAULT_PASSWORD, todayIso, addDays };
