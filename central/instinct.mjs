import { createHash, timingSafeEqual } from 'node:crypto';
import { escape } from './html.mjs';

// Instinct reports its own work state here: it POSTs a small JSON document to / with its
// own credential, and this page renders exactly what arrived plus when it arrived. Nothing
// on this page is written by hand and nothing is invented: if the report is old, the page
// says it is old.
//
// Only the SHA-256 of the push credential lives in this repository. The credential itself
// stays with the sender, so a copy of this source cannot post a report.
export const INSTINCT_TOKEN_SHA256 = 'bcd17967b439116be57c27d53cb4e446fc165de2dc556a341c720ffd6b6ee80f';

const MAX_ITEMS = 24;
const MAX_TITLE = 160;
const MAX_LINE = 280;
const MAX_BODY = 65536;
const MAX_FUTURE_SKEW = 5 * 60 * 1000;
const SHOWN_PER_GROUP = 6;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const STATUSES = new Set(['working', 'review', 'waiting', 'done']);

export const INSTINCT_MAX_BODY = MAX_BODY;

const clean = (value, limit) =>
  typeof value === 'string' ? value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const instant = (value) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

function readItems(list, fallback) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ITEMS).map((item) => ({
    title: clean(item?.title, MAX_TITLE),
    line: clean(item?.line, MAX_LINE),
    at: instant(item?.at),
    status: STATUSES.has(item?.status) ? item.status : fallback,
  })).filter((item) => item.title || item.line);
}

// Accepts only the documented shape. Anything else is rejected outright rather than
// half-rendered, so a bad push can never leave the page showing a mixture.
export function parseInstinctState(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const generatedAt = instant(data.generated_at);
  if (generatedAt === null) return null;
  for (const key of ['running', 'waiting', 'done']) {
    if (data[key] !== undefined && !Array.isArray(data[key])) return null;
  }
  const running = readItems(data.running, 'working');
  const waiting = readItems(data.waiting, 'waiting');
  const done = readItems(data.done, 'done');
  if (running.length + waiting.length + done.length > MAX_ITEMS * 3) return null;
  return { generatedAt, running, waiting, done };
}

// The credential is presented as HTTP Basic "instinct:<token>"; the token is compared
// against its stored hash in constant time.
export function instinctAuthorized(header, tokenHash = INSTINCT_TOKEN_SHA256) {
  if (typeof header !== 'string' || !/^Basic /i.test(header)) return false;
  let decoded;
  try { decoded = Buffer.from(header.slice(6), 'base64').toString('utf8'); } catch { return false; }
  const split = decoded.indexOf(':');
  if (split < 0 || decoded.slice(0, split) !== 'instinct') return false;
  const secret = decoded.slice(split + 1);
  if (secret.length < 32 || secret.length > 256) return false;
  let expected;
  try { expected = Buffer.from(tokenHash, 'hex'); } catch { return false; }
  if (expected.length !== 32) return false;
  const digest = createHash('sha256').update(secret).digest();
  return timingSafeEqual(digest, expected);
}

export function createInstinctState({ now = Date.now } = {}) {
  let report = null;
  let receivedAt = null;
  return {
    accept(raw) {
      const parsed = parseInstinctState(raw);
      if (!parsed) return false;
      report = parsed;
      receivedAt = now();
      return true;
    },
    read() {
      return report ? { ...report, receivedAt } : null;
    },
  };
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const ar = (value) => String(value).replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)]);
const CLOCK = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', hour: 'numeric', minute: '2-digit' });
const clock = (at) => (Number.isFinite(at) ? CLOCK.format(new Date(at)) : '');

function ago(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'دلوقتي';
  if (minutes < 60) {
    if (minutes === 1) return 'دقيقة';
    if (minutes === 2) return 'دقيقتين';
    return ar(minutes) + (minutes <= 10 ? ' دقايق' : ' دقيقة');
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    if (hours === 1) return 'ساعة';
    if (hours === 2) return 'ساعتين';
    return ar(hours) + (hours <= 10 ? ' ساعات' : ' ساعة');
  }
  const days = Math.floor(hours / 24);
  if (days === 1) return 'يوم';
  if (days === 2) return 'يومين';
  return ar(days) + (days <= 10 ? ' أيام' : ' يوم');
}

const STATE_LABEL = { working: 'شغال', review: 'جاهز للمراجعة', waiting: 'مستني ردك', done: 'خلص' };

// A static ring: an arc for work in motion, a full ring for work that is waiting or ready,
// a tick for work that is done. It never claims a percentage we do not have.
function ring(status) {
  if (status === 'done') {
    return '<span class="ring done" aria-hidden="true"><svg viewBox="0 0 28 28" width="26" height="26">' +
      '<circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".45"/>' +
      '<path d="M8.5 14.5l4 4 7-8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
  }
  const full = status === 'waiting' || status === 'review';
  const dash = full ? 75.4 : 52;
  return '<span class="ring ' + status + '" aria-hidden="true"><svg viewBox="0 0 28 28" width="26" height="26">' +
    '<circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".18"/>' +
    '<circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" ' +
    'stroke-dasharray="' + dash + ' 75.4" transform="rotate(-90 14 14)"/></svg></span>';
}

function renderRow(item, now) {
  const age = item.at === null ? '' : ago(now - item.at);
  return '<article class="row">' +
    '<div class="row-body">' +
    '<div class="row-top"><h3>' + escape(item.title) + '</h3>' + (age ? '<span class="age">' + age + '</span>' : '') + '</div>' +
    '<p class="row-line"><span class="state ' + item.status + '">' + STATE_LABEL[item.status] + '</span>' +
    (item.line ? '<span class="dot" aria-hidden="true">·</span>' + escape(item.line) : '') + '</p>' +
    '</div>' + ring(item.status) + '</article>';
}

function renderGroup(label, items, now, emptyText) {
  if (!items.length) return '<section class="group"><h2>' + label + '</h2><p class="empty">' + emptyText + '</p></section>';
  const shown = items.slice(0, SHOWN_PER_GROUP);
  const more = items.length - shown.length;
  return '<section class="group"><h2>' + label + '<span>' + ar(items.length) + '</span></h2>' +
    shown.map((item) => renderRow(item, now)).join('') +
    (more > 0 ? '<p class="more">و ' + ar(more) + ' كمان في نفس القسم</p>' : '') + '</section>';
}

const STYLE = `
:root{color-scheme:dark;--bg:#08090B;--card:#131519;--card-2:#171A20;--line:#22262D;--ink:#F3F5F8;--muted:#9BA3B0;--dim:#6B7280;--work:#6EA8FE;--review:#7BF36A;--wait:#FFC46B;--done:#8B93A1;--brand:#7BF36A}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,"Segoe UI",Tahoma,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--brand);text-decoration:none}
.wrap{max-width:44rem;margin:0 auto;padding:1.6rem 1.1rem 2.4rem}
.head{text-align:center;padding:.6rem 0 1.4rem}
.head h1{font-size:clamp(1.9rem,7vw,2.5rem);margin:0;letter-spacing:-.02em;font-weight:800}
.sub{margin:.5rem 0 0;font-size:.9rem;color:var(--muted)}
.sub b{color:var(--ink);font-weight:700}
.chip{display:inline-flex;align-items:center;gap:.4rem;margin-top:.7rem;padding:.35rem .8rem;border-radius:999px;font-size:.78rem;font-weight:700;background:#15181D;color:var(--muted);border:1px solid var(--line)}
.chip.fresh{background:rgba(123,243,106,.1);color:var(--review);border-color:rgba(123,243,106,.25)}
.chip.stale{background:rgba(255,196,107,.12);color:var(--wait);border-color:rgba(255,196,107,.3)}
.chip .led{width:.45rem;height:.45rem;border-radius:50%;background:currentColor}
.hero{display:grid;grid-template-columns:1fr 1fr;gap:.7rem;margin-bottom:1.5rem}
.hero-card{background:var(--card);border:1px solid var(--line);border-radius:1.35rem;padding:1.15rem 1.1rem;display:flex;flex-direction:column;gap:.2rem;min-height:7.4rem;justify-content:space-between}
.hero-card.wait{border-color:rgba(255,196,107,.35);background:linear-gradient(180deg,rgba(255,196,107,.09),transparent 70%),var(--card)}
.hero-num{font-size:clamp(2.6rem,13vw,3.4rem);font-weight:800;line-height:1;letter-spacing:-.03em}
.hero-card.wait .hero-num{color:var(--wait)}
.hero-label{font-size:.95rem;color:var(--muted);font-weight:600}
.group{margin:0 0 1.6rem}
.group h2{display:flex;align-items:center;gap:.5rem;font-size:.86rem;font-weight:700;letter-spacing:.02em;color:var(--dim);margin:0 0 .7rem;padding:0 .2rem}
.group h2 span{margin-inline-start:auto;color:var(--dim);font-weight:600}
.row{display:grid;grid-template-columns:1fr auto;gap:.9rem;align-items:start;background:var(--card);border:1px solid var(--line);border-radius:1.15rem;padding:1rem 1.05rem;margin-bottom:.6rem}
.row-body{min-width:0}
.row-top{display:flex;align-items:baseline;gap:.7rem;justify-content:space-between}
.row-top h3{margin:0;font-size:1.02rem;font-weight:700;line-height:1.45;letter-spacing:-.01em}
.age{font-size:.8rem;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.row-line{margin:.35rem 0 0;font-size:.87rem;color:var(--muted);line-height:1.55}
.row-line .dot{opacity:.5;margin:0 .35rem}
.state{font-weight:700}
.state.working{color:var(--work)}
.state.review{color:var(--review)}
.state.waiting{color:var(--wait)}
.state.done{color:var(--done)}
.ring{display:inline-flex;align-items:center;justify-content:center;color:var(--dim);flex:0 0 auto;margin-top:.15rem}
.ring.working{color:var(--work)}
.ring.review{color:var(--review)}
.ring.waiting{color:var(--wait)}
.ring.done{color:var(--review)}
.empty{margin:0;padding:1rem 1.05rem;border:1px dashed var(--line);border-radius:1rem;color:var(--dim);font-size:.9rem}
.more{margin:.2rem .2rem 0;font-size:.8rem;color:var(--dim)}
.alert{margin:0 0 1.3rem;padding:.9rem 1.05rem;border-radius:1rem;background:rgba(255,196,107,.1);border:1px solid rgba(255,196,107,.28);color:#FFD9A0;font-size:.9rem;line-height:1.6}
.blank{background:var(--card);border:1px solid var(--line);border-radius:1.35rem;padding:1.5rem 1.2rem;text-align:center}
.blank h2{margin:.2rem 0 .5rem;font-size:1.1rem}
.blank p{margin:0;color:var(--muted);font-size:.92rem}
.foot{margin-top:1.8rem;padding-top:1.1rem;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:.6rem;justify-content:space-between;align-items:center}
.foot a{display:inline-flex;align-items:center;gap:.35rem;font-size:.85rem;padding:.5rem .9rem;border-radius:999px;border:1px solid var(--line);color:var(--ink);background:var(--card)}
.fine{margin:.9rem 0 0;font-size:.76rem;color:var(--dim);line-height:1.7}
@media(max-width:420px){.hero-card{min-height:6.6rem;padding:1rem}.row{padding:.9rem}.row-top h3{font-size:.98rem}}
@media(min-width:760px){.wrap{padding-top:2.4rem}.hero{gap:.9rem}}
`;

export function renderInstinctPage(state, now = Date.now()) {
  const head = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#08090B">' +
    '<meta name="robots" content="noindex"><title>شغل انستكنت</title><style>' + STYLE + '</style></head><body><div class="wrap">';
  const foot = '<div class="foot"><a href="/?section=instinct">تحديث</a><a href="/?section=overview">مساحة العمل</a></div>' +
    '<p class="fine">الأرقام دي جاية من انستكنت نفسه. الصفحة بتعرض التقرير زي ما وصل، ووقت آخر تقرير مكتوب فوق — لو قديم، يبقى الشغل اللي بعده مش ظاهر هنا.</p></div></body></html>';

  if (!state) {
    return head + '<header class="head"><h1>شغل انستكنت</h1><p class="sub">لسه مافيش تقرير وصل</p>' +
      '<span class="chip"><span class="led"></span>مافيش بيانات</span></header>' +
      '<div class="blank"><h2>مافيش تقرير من انستكنت لسه</h2>' +
      '<p>الصفحة دي بتعرض اللي انستكنت بيبعته. مافيش تقرير يعني مافيش أرقام — ومش هنحط أرقام من عندنا.</p></div>' + foot;
  }

  const age = Math.max(0, now - state.generatedAt);
  const fresh = age < 20 * 60 * 1000;
  const stale = age >= 90 * 60 * 1000;
  const future = state.generatedAt - now > MAX_FUTURE_SKEW;
  const chip = fresh ? '<span class="chip fresh"><span class="led"></span>محدّث</span>'
    : stale ? '<span class="chip stale">البيانات قديمة</span>'
      : '<span class="chip"><span class="led"></span>آخر تحديث قبل ' + ago(age) + '</span>';
  const alert = future
    ? '<p class="alert">وقت التقرير في المستقبل. الساعة على السيرفر أو على المرسل مش مضبوطة، فخد الوقت هنا بحذر.</p>'
    : stale
      ? '<p class="alert">آخر تقرير من انستكنت كان قبل ' + ago(age) + ' (' + clock(state.generatedAt) + '). أي شغل حصل بعد كده مش ظاهر هنا.</p>'
      : '';
  const waitingCount = state.waiting.length;
  const workingCount = state.running.length;

  return head +
    '<header class="head"><h1>شغل انستكنت</h1>' +
    '<p class="sub">آخر تحديث <b>' + clock(state.generatedAt) + '</b> · قبل ' + ago(age) + '</p>' + chip + '</header>' +
    alert +
    '<section class="hero">' +
    '<div class="hero-card"><span class="hero-num">' + ar(workingCount) + '</span><span class="hero-label">شغال دلوقتي</span></div>' +
    '<div class="hero-card wait"><span class="hero-num">' + ar(waitingCount) + '</span><span class="hero-label">مستني ردك</span></div>' +
    '</section>' +
    renderGroup('مستني ردك', state.waiting, now, 'مفيش حاجة مستنياك دلوقتي.') +
    renderGroup('شغال عليه', state.running, now, 'مفيش حاجة مفتوحة دلوقتي.') +
    renderGroup('خلص النهاردة', state.done, now, 'مافيش حاجة خلصت النهاردة.') +
    foot;
}

// A quiet pointer from the workspace overview to the full page.
export function renderInstinctLink() {
  return '<section class="panel"><div class="panel-heading"><div><h2>شغل انستكنت</h2>' +
    '<p>صفحة لوحدها فيها اللي شغال دلوقتي، واللي مستني ردك، واللي خلص النهاردة.</p></div>' +
    '<a class="button primary" href="/?section=instinct">افتح الصفحة</a></div></section>';
}
