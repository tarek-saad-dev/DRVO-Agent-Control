import { escape, shortSha } from './html.mjs';
import { css } from './styles.mjs';

// The unauthenticated front door. It is served only when the request carries no query at all,
// and it renders nothing private: no counts, no device state, no project domains.
const PILLARS = [
  ['المشاريع', 'كل مشاريع DRVO المسجّلة على السيرفر وحالة كل واحد، من مواقع العملاء للأنظمة الداخلية.'],
  ['الوكلاء', 'فريق الوكلاء اللي بيشتغل على المهام، مين متصل، ومين شغال على إيه دلوقتي.'],
  ['المهام والخطط', 'متابعة المهام والخطط والموافقات، والنشر من غير ما تفتح جهاز Windows.'],
];

const STEPS = [
  ['Windows', 'البيانات والتنفيذ', 'قاعدة البيانات وChrome والشغل الفعلي على جهازك.'],
  ['السيرفر', 'غرفة التحكم', 'الواجهة اللي بتشوفها، وبتستقبل نبضة الحالة من الجهاز.'],
  ['GitHub', 'الكود والإصدارات', 'مصدر الكود، البناء، والإصدارات الموقّعة.'],
];

export function renderLanding({ version = null, commit = null } = {}) {
  const safeVersion = typeof version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) ? version : null;
  const sha = shortSha(commit);
  const meta = [
    '<span class="chip live"><span class="dot" aria-hidden="true"></span>الخدمة تعمل</span>',
    safeVersion ? '<span class="chip">إصدار <bdi dir="ltr">' + escape(safeVersion) + '</bdi></span>' : '',
    sha ? '<span class="chip">بناء <bdi dir="ltr">' + escape(sha) + '</bdi></span>' : '',
  ].filter(Boolean).join('');
  return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>DRVO Agent Control</title><style>${css}</style></head>
<body class="landing">
<a class="skip" href="#main">انتقل للمحتوى</a>
<header class="top landing-top"><a href="/" class="brand"><span class="brand-mark" aria-hidden="true">D</span><span>DRVO <small>AGENT CONTROL</small></span></a>
<div class="directory-actions"><a class="button" href="https://drvotech.com" rel="noreferrer">drvotech.com</a><a class="button primary" href="/?section=instinct">شغل انستكنت</a></div></header>
<main id="main" class="landing-main">
<section class="hero">
<div class="eyebrow">DRVO TECH · COMPANY OS</div>
<h1>كل شغل DRVO في شاشة واحدة</h1>
<p class="hero-lead">المشاريع اللي شغالة على السيرفر، الوكلاء اللي بينفذوا، والمهام اللي ماشية — مكان واحد بدل ما تلف بين أدوات وريبوهات.</p>
<div class="hero-meta">${meta}</div>
<div class="directory-actions hero-actions"><a class="button primary" href="/?section=instinct">شغل انستكنت</a><a class="button" href="https://github.com/tarek-saad-dev/DRVO-Agent-Control" rel="noreferrer">الكود على GitHub</a></div>
</section>
<section class="landing-pillars" aria-label="أقسام غرفة التحكم">${PILLARS.map(([title, text], index) =>
  '<article class="pillar"><span class="pillar-index" aria-hidden="true">0' + (index + 1) + '</span><h2>' + escape(title) + '</h2><p>' + escape(text) + '</p></article>').join('')}
</section>
<section class="panel landing-flow"><div class="panel-heading"><div><h2>النظام بيتحرك إزاي</h2><p>الشغل الفعلي على جهازك، والواجهة على السيرفر، والكود على GitHub.</p></div><span class="tag">Hybrid</span></div>
<ol class="steps">${STEPS.map(([title, role, text]) =>
  '<li><bdi>' + escape(title) + '</bdi><strong>' + escape(role) + '</strong><span>' + escape(text) + '</span></li>').join('')}</ol></section>
<section class="panel landing-access"><div><h2>الأرقام والتفاصيل</h2><p>الصفحة دي مفتوحة من غير يوزر ولا باسورد. اضغط على «شغل انستكنت» تشوف اللي شغال عليه، واللي مستني منك، واللي خلص النهاردة — والمشاريع والوكلاء والمهام في «نظرة عامة».</p></div>
<a class="button primary" href="/?section=overview">افتح مساحة العمل</a></section>
</main>
<footer class="landing-foot"><span>DRVO Tech · الإسكندرية</span><span><a href="https://drvotech.com" rel="noreferrer">drvotech.com</a> · <a href="https://github.com/tarek-saad-dev/DRVO-Agent-Control" rel="noreferrer">GitHub</a></span></footer>
</body></html>`;
}
