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
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export const INSTINCT_MAX_BODY = MAX_BODY;

const clean = (value, limit) =>
  typeof value === 'string' ? value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const instant = (value) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

function readItems(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ITEMS).map((item) => ({
    title: clean(item?.title, MAX_TITLE),
    line: clean(item?.line, MAX_LINE),
    at: instant(item?.at),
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
  const running = readItems(data.running);
  const waiting = readItems(data.waiting);
  const done = readItems(data.done);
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
const DAY = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', weekday: 'long', day: 'numeric', month: 'long' });
const clock = (at) => (Number.isFinite(at) ? CLOCK.format(new Date(at)) : '');
const day = (at) => (Number.isFinite(at) ? DAY.format(new Date(at)) : '');

function ago(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'دلوقتي';
  if (minutes < 60) {
    if (minutes === 1) return 'قبل دقيقة';
    if (minutes === 2) return 'قبل دقيقتين';
    return 'قبل ' + ar(minutes) + (minutes <= 10 ? ' دقايق' : ' دقيقة');
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    if (hours === 1) return 'قبل ساعة';
    if (hours === 2) return 'قبل ساعتين';
    return 'قبل ' + ar(hours) + (hours <= 10 ? ' ساعات' : ' ساعة');
  }
  const days = Math.floor(hours / 24);
  if (days === 1) return 'قبل يوم';
  if (days === 2) return 'قبل يومين';
  return 'قبل ' + ar(days) + (days <= 10 ? ' أيام' : ' يوم');
}

const STYLE = '<style>'
  + '.instinct-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:.8rem}'
  + '.instinct-head h2{margin:.1rem 0 .2rem}'
  + '.instinct-fresh{margin:0;font-size:.88rem;color:var(--muted)}'
  + '.instinct-fresh b{color:var(--ink);font-weight:700}'
  + '.instinct-chip{display:inline-flex;align-items:center;gap:.4rem;padding:.4rem .7rem;border-radius:var(--radius-sm);font-size:.78rem;font-weight:700;white-space:nowrap;border:1px solid transparent}'
  + '.instinct-chip.fresh{background:var(--accent-soft);color:var(--accent)}'
  + '.instinct-chip.warm{background:var(--surface-2);color:var(--muted);border-color:var(--line)}'
  + '.instinct-chip.stale{background:var(--amber);color:var(--warning)}'
  + '.instinct-chip.none{background:var(--surface-2);color:var(--muted);border-color:var(--line)}'
  + '.instinct-counts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.6rem;margin:1rem 0 0}'
  + '.instinct-count{background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius-sm);padding:.7rem .8rem;display:flex;flex-direction:column;gap:.1rem}'
  + '.instinct-count b{font-size:1.5rem;font-weight:800;line-height:1.1;letter-spacing:-.02em}'
  + '.instinct-count span{font-size:.78rem;color:var(--muted)}'
  + '.instinct-count.wait b{color:var(--accent)}'
  + '.instinct-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr));gap:.8rem;margin-top:1rem}'
  + '.instinct-col{background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius-sm);padding:.85rem .9rem}'
  + '.instinct-col.wait{border-color:var(--accent);background:var(--surface)}'
  + '.instinct-col h3{font-size:.92rem;margin-bottom:.55rem;display:flex;justify-content:space-between;gap:.5rem;align-items:baseline}'
  + '.instinct-col h3 span{font-size:.72rem;color:var(--muted);font-weight:600}'
  + '.instinct-col ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.55rem}'
  + '.instinct-col li{display:flex;flex-direction:column;gap:.15rem;padding-bottom:.55rem;border-bottom:1px dashed var(--line)}'
  + '.instinct-col li:last-child{border-bottom:0;padding-bottom:0}'
  + '.instinct-item-title{font-size:.9rem;font-weight:650;line-height:1.45}'
  + '.instinct-item-line{font-size:.82rem;color:var(--muted);line-height:1.5}'
  + '.instinct-item-at{font-size:.72rem;color:var(--muted);font-variant-numeric:tabular-nums}'
  + '.instinct-empty{margin:0;font-size:.84rem;color:var(--muted)}'
  + '.instinct-alert{margin:.9rem 0 0;padding:.6rem .8rem;border-radius:var(--radius-sm);background:var(--amber);color:var(--warning);font-size:.85rem;font-weight:600}'
  + '.instinct-foot{margin:.9rem 0 0;font-size:.78rem;color:var(--muted)}'
  + '@media(max-width:560px){.instinct-counts{grid-template-columns:1fr;gap:.45rem}.instinct-count{flex-direction:row;align-items:baseline;justify-content:space-between}.instinct-count b{font-size:1.2rem}}'
  + '</style>';

function renderColumn(label, items, emptyText, kind, now) {
  const today = DAY.format(new Date(now));
  const body = items.length
    ? '<ul>' + items.map((item) =>
      '<li>' + (item.title ? '<span class="instinct-item-title">' + escape(item.title) + '</span>' : '') +
      (item.line ? '<span class="instinct-item-line">' + escape(item.line) + '</span>' : '') +
      (item.at !== null ? '<span class="instinct-item-at">' +
        (DAY.format(new Date(item.at)) === today ? clock(item.at) : ago(now - item.at)) + '</span>' : '') + '</li>').join('') + '</ul>'
    : '<p class="instinct-empty">' + emptyText + '</p>';
  return '<div class="instinct-col' + (kind === 'wait' ? ' wait' : '') + '"><h3>' + label +
    '<span>' + ar(items.length) + '</span></h3>' + body + '</div>';
}

export function renderInstinct(state, now = Date.now(), { standalone = false } = {}) {
  const title = standalone ? '' : '<div class="eyebrow">INSTINCT</div><h2>شغل انستكنت</h2>';
  if (!state) {
    return '<section class="panel instinct">' + STYLE +
      '<div class="instinct-head"><div>' + title +
      '<p class="instinct-fresh">لسه مافيش تقرير وصل من انستكنت على السيرفر ده.</p></div>' +
      '<span class="instinct-chip none">مافيش بيانات</span></div>' +
      '<p class="instinct-alert">الصفحة دي بتعرض تقرير انستكنت زي ما وصل. مافيش تقرير يعني مافيش أرقام — ومش هنحط أرقام من عندنا.</p>' +
      '<p class="instinct-foot">التقرير بيوصل من انستكنت نفسه على العنوان ده، والوقت اللي فوق بيتحدّث مع كل تقرير.</p></section>';
  }
  const age = Math.max(0, now - state.generatedAt);
  const fresh = age < 20 * 60 * 1000;
  const stale = age >= 90 * 60 * 1000;
  const chip = fresh ? '<span class="instinct-chip fresh"><span class="dot" aria-hidden="true"></span>محدّث</span>'
    : stale ? '<span class="instinct-chip stale">البيانات قديمة</span>'
      : '<span class="instinct-chip warm">' + ago(age) + '</span>';
  const future = state.generatedAt - now > MAX_FUTURE_SKEW;
  const alert = future
    ? '<p class="instinct-alert">التقرير اللي وصل بيقول إن وقته في المستقبل. الساعة على السيرفر أو على المرسل مش مضبوطة، فخد الوقت هنا بحذر.</p>'
    : stale
      ? '<p class="instinct-alert">آخر تقرير من انستكنت كان ' + ago(age) + ' (' + clock(state.generatedAt) + '). أي شغل حصل بعد كده مش ظاهر هنا، والوقت اللي فوق هو الحقيقة مش تخمين.</p>'
      : '';
  const counts = '<div class="instinct-counts">' +
    '<div class="instinct-count"><b>' + ar(state.running.length) + '</b><span>شغال عليه</span></div>' +
    '<div class="instinct-count wait"><b>' + ar(state.waiting.length) + '</b><span>مستني منك</span></div>' +
    '<div class="instinct-count"><b>' + ar(state.done.length) + '</b><span>خلص النهاردة</span></div></div>';
  const columns = '<div class="instinct-cols">' +
    renderColumn('شغال عليه', state.running, 'مفيش حاجة مفتوحة دلوقتي.', 'run', now) +
    renderColumn('مستني منك', state.waiting, 'مفيش حاجة مستنياك دلوقتي.', 'wait', now) +
    renderColumn('خلص النهاردة', state.done, 'مافيش حاجة خلصت النهاردة.', 'done', now) + '</div>';
  return '<section class="panel instinct">' + STYLE +
    '<div class="instinct-head"><div>' + title +
    '<p class="instinct-fresh">آخر تقرير: <b>' + clock(state.generatedAt) + '</b> · ' + ago(age) +
    (day(state.generatedAt) ? ' · ' + escape(day(state.generatedAt)) : '') + '</p></div>' + chip + '</div>' +
    alert + counts + columns +
    '<p class="instinct-foot">التقرير جاي من انستكنت نفسه، والصفحة بتعرضه زي ما وصل. آخر مرة السيرفر استلم تقرير: ' +
    clock(state.receivedAt) + '.</p></section>';
}
