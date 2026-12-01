'use strict';
// Syndromic classification of a free-text diagnosis (used for outbreak surveillance).
const GI = /إسهال|اسهال|كوليرا|التهاب معدة وأمعاء|التهاب المعدة والأمعاء|تسمم غذائي|قيء|جفاف|زحار/;
const RESP = /سعال|كحة|التهاب رئوي|التهاب الشعب|ربو|ضيق نفس|ضيق تنفس|التهاب الجهاز التنفسي|زكام|إنفلونزا|انفلونزا/;
const FEVER = /حمى|حمّى|ملاريا|ضنك|تيفوئيد/;
function classify(dx) {
  const s = String(dx || '');
  if (GI.test(s)) return 'gi';
  if (RESP.test(s)) return 'resp';
  if (FEVER.test(s)) return 'fever';
  return null;
}
const roleIdFromSpecialty = sp => /مختبر/.test(sp) ? 'lab' : /صيدل/.test(sp) ? 'pharmacist' : /استقبال/.test(sp) ? 'reception' : /إدارة|مدير/.test(sp) ? 'hospital_manager' : 'doctor';
const specLabel = sp => String(sp || '').replace(/^(طبيب|طبيبة|طب|أخصائي)\s+/, '').trim();
module.exports = { classify, roleIdFromSpecialty, specLabel };
