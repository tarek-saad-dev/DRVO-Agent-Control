import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { escape } from './html.mjs';

// Instinct reports its own work state here: it POSTs a small JSON document to / with its
// own credential, and this page renders exactly what arrived plus when it arrived. Nothing
// on this page is written by hand and nothing is invented: if the report is old, the page
// says it is old.
//
// One task, one state. A task is either being worked on, waiting on the owner, or done —
// never two of those — so the numbers on the page always add up to the total.
//
// Only the SHA-256 of the push credential lives in this repository. The credential itself
// stays with the sender, so a copy of this source cannot post a report.
export const INSTINCT_TOKEN_SHA256 = 'bcd17967b439116be57c27d53cb4e446fc165de2dc556a341c720ffd6b6ee80f';
// The detail view (task titles, the lines, the copy buttons) is not public: it renders only for
// a request that carries this private view key in the link, or for the operator's own credential.
// Only the hash lives here, so a copy of this source cannot open the detail view.
export const INSTINCT_VIEW_SHA256 = 'cda020830ff5898c6254e2dbf2e5fcf1e3dcd6daaa21e2c3a72c653f2e8c130e';

// The key arrives as a query value, so it is compared against its stored hash in constant time
// and nothing else about it is kept.
export function viewAuthorized(value, viewHash = INSTINCT_VIEW_SHA256) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 128) return false;
  let expected;
  try { expected = Buffer.from(viewHash, 'hex'); } catch { return false; }
  if (expected.length !== 32) return false;
  return timingSafeEqual(createHash('sha256').update(value).digest(), expected);
}

// Opening the keyed link once leaves a cookie behind, so he does not have to keep the long link
// handy on his phone. The cookie never carries the key: it is derived from it with a one-way
// function, and only the hash of that derived value is stored here. So the repository cannot be
// used to mint the cookie, and a new key invalidates every cookie left by the old one.
export const INSTINCT_VIEW_COOKIE = 'instinct_view';
export const INSTINCT_VIEW_COOKIE_SECONDS = 365 * 24 * 60 * 60;
export const INSTINCT_VIEW_COOKIE_SHA256 = '04762cb702b51ef2de5961cc5525efba5fcccb938bd63e4ceab16ff1a3ca264e';

export function viewCookieFor(key) {
  return createHmac('sha256', key).update('instinct-view-cookie-v1').digest('hex');
}

export function viewCookieAuthorized(header, cookieHash = INSTINCT_VIEW_COOKIE_SHA256) {
  if (typeof header !== 'string' || header === '') return false;
  let value = null;
  for (const part of header.split(';')) {
    const split = part.indexOf('=');
    if (split < 0) continue;
    if (part.slice(0, split).trim() === INSTINCT_VIEW_COOKIE) { value = part.slice(split + 1).trim(); break; }
  }
  if (value === null || !/^[a-f0-9]{64}$/.test(value)) return false;
  let expected;
  try { expected = Buffer.from(cookieHash, 'hex'); } catch { return false; }
  if (expected.length !== 32) return false;
  return timingSafeEqual(createHash('sha256').update(value).digest(), expected);
}

const MAX_ITEMS = 40;
const MAX_TITLE = 160;
const MAX_LINE = 280;
const MAX_BODY = 65536;
const MAX_RECS = 5;
const MAX_REC_TEXT = 240;
const MAX_REC_WHY = 160;
const MAX_QUESTION = 400;
const MAX_QUESTIONS = 20;
const MAX_ANSWER = 600;
const MAX_ANSWERS = 20;
const ASK_GAP_MS = 30 * 1000;
const MAX_FUTURE_SKEW = 5 * 60 * 1000;
const SHOWN_PER_GROUP = 6;
const REFRESH_SECONDS = 60;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const STATUSES = new Set(['working', 'review', 'waiting', 'queued', 'done']);
const CHATS = new Set(['telegram', 'app']);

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
    id: clean(item?.id, 64),
    title: clean(item?.title, MAX_TITLE),
    line: clean(item?.line, MAX_LINE),
    at: instant(item?.at),
    chat: CHATS.has(item?.chat) ? item.chat : null,
    status: STATUSES.has(item?.status) ? item.status : fallback,
  })).filter((item) => item.title || item.line);
}

// What he should do next, written by Instinct from the same state the report carries. It is a
// recommendation, not work: an empty list renders nothing and nothing here is invented.
function readRecommendations(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_RECS).map((item, index) => ({
    id: clean(item?.id, 64) || 'rec-' + (index + 1),
    text: clean(item?.text, MAX_REC_TEXT),
    why: clean(item?.why, MAX_REC_WHY),
    todo: clean(item?.todo, 64),
    at: instant(item?.at),
  })).filter((item) => item.text !== '');
}

// An answer to a question he asked on the page. Answers ride in on the report, keyed by the
// question they belong to, and the pair is kept on disk so a restart does not lose one.
function readAnswers(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ANSWERS).map((item) => ({
    id: clean(item?.id ?? item?.question, 64),
    text: clean(item?.text, MAX_ANSWER),
    at: instant(item?.at),
  })).filter((item) => item.id !== '' && item.text !== '');
}

// A report that names the same work twice is one task: the id when it sends one, otherwise
// the title. The line is deliberately not part of the key, because the same task gets a new
// line as it moves.
const key = (item) => item.id || item.title.replace(/\s+/g, ' ').trim().toLowerCase();
// The card's own identity in the close form: opaque, stable, and never the title itself.
const token = (item) => 'k' + createHash('sha256').update(key(item)).digest('hex').slice(0, 16);

// One task, one state. If a report names the same work twice, the version that says it is
// waiting on the owner wins, because that is the state his next move is blocking.
const PRIORITY = { waiting: 0, working: 1, review: 2, queued: 3, done: 4 };
function oneStatePerTask(items) {
  const seen = new Map();
  for (const item of items) {
    const id = key(item);
    const previous = seen.get(id);
    if (!previous || PRIORITY[item.status] < PRIORITY[previous.status]) seen.set(id, item);
  }
  return [...seen.values()];
}

function summarise(tasks) {
  const counts = { working: 0, waiting: 0, review: 0, queued: 0, done: 0 };
  for (const task of tasks) counts[task.status] += 1;
  return { tasks, counts, total: tasks.length };
}

// Accepts only the documented shape. Anything else is rejected outright rather than
// half-rendered, so a bad push can never leave the page showing a mixture.
export function parseInstinctState(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const generatedAt = instant(data.generated_at);
  if (generatedAt === null) return null;
  if (data.tasks !== undefined && !Array.isArray(data.tasks)) return null;
  for (const section of ['running', 'waiting', 'done']) {
    if (data[section] !== undefined && !Array.isArray(data[section])) return null;
  }
  const tasks = Array.isArray(data.tasks)
    ? oneStatePerTask(readItems(data.tasks, 'working'))
    : oneStatePerTask([
      ...readItems(data.waiting, 'waiting'),
      ...readItems(data.running, 'working'),
      ...readItems(data.done, 'done'),
    ]);
  if (tasks.length > MAX_ITEMS * 3) return null;
  // How many agents are running right now, counted independently of the todo list. A report
  // without it is still valid; the page then falls back to the tasks it can see.
  const runningAgents = Number.isInteger(data.running_agents) && data.running_agents >= 0 && data.running_agents <= 500
    ? data.running_agents : null;
  const runningWindow = Number.isInteger(data.running_window_minutes) && data.running_window_minutes > 0 && data.running_window_minutes <= 120
    ? data.running_window_minutes : null;
  // Two optional lists that ride along with the report. Neither is work, so a report without
  // them is still a valid report and the page simply renders nothing extra.
  const recommendations = readRecommendations(data.recommendations);
  const answers = readAnswers(data.answers);
  return { generatedAt, runningAgents, runningWindow, recommendations, answers, ...summarise(tasks) };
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

// He can close a card from the page before the next report catches up. That dismissal is kept
// here, in memory, keyed by the same identity the report uses, and it only ever hides a card:
// it never edits the report, and it is forgotten as soon as the work stops being reported.
export function createInstinctState({ now = Date.now, store = null } = {}) {
  let report = null;
  let receivedAt = null;
  // The dismissals outlive a restart: they are read back from the store on start and written
  // on every change, so a card he closed does not come back when the service is restarted.
  const saved = store && typeof store.read === 'function' ? store.read() : null;
  const hidden = new Set(Array.isArray(saved?.hidden) ? saved.hidden : []);
  const closed = new Map(Array.isArray(saved?.closed) ? saved.closed.map((entry) => [entry.key, entry]) : []);
  // The questions he asked on the page and the answers that came back. They live in the same
  // file as the closed cards, so a restart or a release does not swallow a question.
  const questions = Array.isArray(saved?.questions)
    ? saved.questions.filter((entry) => typeof entry?.id === 'string' && typeof entry?.text === 'string').slice(-MAX_QUESTIONS)
    : [];
  const answers = new Map(Array.isArray(saved?.answers)
    ? saved.answers.filter((entry) => typeof entry?.id === 'string' && typeof entry?.text === 'string').map((entry) => [entry.id, entry])
    : []);
  let lastAskedAt = null;
  let lastWriteError = null;
  const persist = () => {
    if (!store || typeof store.write !== 'function') return;
    try {
      store.write({ hidden: [...hidden], closed: [...closed.values()], questions, answers: [...answers.values()] });
      lastWriteError = null;
    } catch (error) {
      // The page keeps working from memory, but the failure is reported instead of hidden:
      // a close that cannot be saved must not look saved.
      lastWriteError = String(error?.code || error?.message || error);
    }
  };
  const visible = (parsed) => ({
    generatedAt: parsed.generatedAt,
    runningAgents: parsed.runningAgents,
    runningWindow: parsed.runningWindow,
    recommendations: parsed.recommendations ?? [],
    ...summarise(parsed.tasks.filter((task) => !hidden.has(key(task)))),
  });
  return {
    accept(raw) {
      const parsed = parseInstinctState(raw);
      if (!parsed) return false;
      const present = new Set(parsed.tasks.map(key));
      for (const id of [...hidden]) if (!present.has(id)) hidden.delete(id);
      for (const id of [...closed.keys()]) if (!present.has(id)) closed.delete(id);
      // An answer that came back with this report belongs to a question he asked here, and it is
      // written to the same file so the pair stays together.
      for (const answer of parsed.answers) {
        if (answers.has(answer.id)) continue;
        answers.set(answer.id, { id: answer.id, text: answer.text, at: answer.at ?? now() });
      }
      while (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value);
      persist();
      report = parsed;
      receivedAt = now();
      return true;
    },
    read() {
      return report ? { ...visible(report), receivedAt } : null;
    },
    // He asks from the page. One question per half minute, so a double tap is not two questions.
    ask(raw) {
      const text = clean(raw, MAX_QUESTION);
      if (text.length < 3) return { ok: false, reason: 'empty' };
      const at = now();
      if (lastAskedAt !== null && at - lastAskedAt < ASK_GAP_MS) return { ok: false, reason: 'slow' };
      lastAskedAt = at;
      const id = 'q' + createHash('sha256').update(text).update(String(at)).digest('hex').slice(0, 12);
      if (questions.some((entry) => entry.id === id)) return { ok: true, id };
      questions.push({ id, text, at });
      while (questions.length > MAX_QUESTIONS) questions.shift();
      persist();
      return { ok: true, id };
    },
    // What Instinct still has to answer: questions with no answer yet, oldest first.
    questions() {
      return questions.filter((entry) => !answers.has(entry.id)).map((entry) => ({ ...entry }));
    },
    // The last few questions with their answers, for the page.
    recentQuestions(limit = 5) {
      return questions.slice(-limit).reverse().map((entry) => ({
        id: entry.id,
        text: entry.text,
        at: entry.at,
        answer: answers.get(entry.id) ?? null,
      }));
    },
    dismiss(id, title) {
      if (!report) return false;
      const wanted = clean(id, 64);
      if (!wanted) return false;
      const match = report.tasks.find((task) => token(task) === wanted || task.id === wanted || key(task) === wanted) ||
        report.tasks.find((task) => clean(title, MAX_TITLE) !== '' && task.title === clean(title, MAX_TITLE));
      if (!match) return false;
      hidden.add(key(match));
      if (!closed.has(key(match))) {
        closed.set(key(match), { key: key(match), id: match.id || key(match), title: match.title, at: now() });
        persist();
      }
      return true;
    },
    actions() {
      return [...closed.values()].map((entry) => ({ ...entry }));
    },
    // What the state file is doing, so a silent failure is visible from outside.
    state() {
      return {
        path: store?.path ?? null,
        writable: store ? lastWriteError === null : false,
        error: lastWriteError ?? store?.error?.() ?? null,
        closed: closed.size,
        questions: questions.length,
        unanswered: questions.filter((entry) => !answers.has(entry.id)).length,
        answers: answers.size,
      };
    },
  };
}


// The dismissals live in one small JSON file next to the service so a restart does not bring a
// closed card back. A missing or unreadable file is an empty set, never an error: the page must
// keep answering even if the disk does not.
export function fileStore(path) {
  if (typeof path !== 'string' || path === '') return null;
  let lastError = null;
  return {
    path,
    read() {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch (error) {
        // A missing file is normal on the first run; anything else is worth reporting.
        if (error?.code !== 'ENOENT') lastError = String(error?.code || error?.message || error);
        return null;
      }
    },
    write(value) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        const temporary = path + '.tmp';
        writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
        renameSync(temporary, path);
        lastError = null;
      } catch (error) {
        lastError = String(error?.code || error?.message || error);
        throw error;
      }
    },
    error() { return lastError; },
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

// «قبل دلوقتي» is not Arabic anyone writes. A thing that changed within the minute says so on its
// own; anything older carries «قبل».
const when = (ms) => {
  const label = ago(ms);
  return label === 'دلوقتي' ? label : 'قبل ' + label;
};

const STATE_LABEL = { working: 'شغال', review: 'جاهز للمراجعة', waiting: 'مستني ردك', queued: 'مستني دوره', done: 'خلص' };

const CHAT_LABEL = { telegram: 'التليجرام', app: 'الشات' };
const TELEGRAM_URL = 'https://t.me/instinct_telegram_bot';

// The two sentences he takes back to the chat. He said he loses the thread composing them, so
// the page writes them and the button copies them; the todo id rides along at the end so the
// sentence lands on exactly one task even when two share a title.
const COPY = {
  close: (item) => 'اقفل تاسك «' + item.title + '» — خلصت منه.' + (item.id ? ' [' + item.id + ']' : ''),
  status: (item) => 'إيه آخر حاجة في تاسك «' + item.title + '»؟ واقف على إيه دلوقتي؟' + (item.id ? ' [' + item.id + ']' : ''),
};

function renderRow(item, now) {
  // Every card says when its own state last changed. A card with no time says so instead of
  // borrowing the report's time, and the age is recomputed on each 60-second reload.
  const age = item.at === null ? 'من غير وقت' : 'آخر تغيير قبل ' + ago(now - item.at);
  const chat = item.chat
    ? item.chat === 'telegram'
      ? '<a class="chat" href="' + TELEGRAM_URL + '" target="_blank" rel="noreferrer noopener">افتح ' + CHAT_LABEL.telegram + '</a>'
      : '<span class="chat">' + CHAT_LABEL.app + '</span>'
    : '';
  return '<article class="row ' + item.status + '">' +
    '<div class="row-top"><h3>' + escape(item.title) + '</h3><span class="age">' + age + '</span></div>' +
    '<p class="row-line"><span class="state ' + item.status + '">' + STATE_LABEL[item.status] + '</span>' +
    (item.line ? '<span class="sep" aria-hidden="true">·</span>' + escape(item.line) : '') + '</p>' +
    '<div class="row-actions">' + chat +
    '<button type="button" class="copy close" data-copy="' + escape(COPY.close(item)) + '">اقفلها — خلصت</button>' +
    '<button type="button" class="copy ask" data-copy="' + escape(COPY.status(item)) + '">اسأل عنها</button>' +
    '</div></article>';
}

// The open page carries numbers and nothing else: no task titles, no one-line details, no names,
// no ids. The detail view is the same page rendered for the private link, and it is the only
// place a title reaches the browser.
function renderGroup(label, items, detail, now) {
  if (!items.length) return '';
  const head = '<section class="group"><h2>' + label + '<span>' + ar(items.length) + '</span></h2>';
  if (!detail) return head + '<p class="more">العدد بس. تفاصيل الشغل في الشات.</p></section>';
  return head + items.map((item) => renderRow(item, now)).join('') + '</section>';
}

// Done work keeps its number and loses its names, on the public page and on the private one:
// he only asked to read the tasks that are still moving.
function renderDone(items, detail) {
  if (!items.length) return '';
  return '<section class="group"><h2>خلص<span>' + ar(items.length) + '</span></h2>' +
    '<p class="more">' + (detail ? 'اللي خلص النهاردة — الأعداد بس.' : 'العدد بس. تفاصيل الشغل في الشات.') + '</p></section>';
}

// What he should do next. Instinct writes these from the same state the report carries, and they
// render only on the private view: a recommendation names real work.
function renderRecommendations(items, now) {
  if (!items.length) return '';
  return '<section class="group"><h2>اللي بعده<span>' + ar(items.length) + '</span></h2>' +
    items.map((item) => '<article class="row rec">' +
      '<div class="row-top"><h3>' + escape(item.text) + '</h3>' +
      (item.at === null ? '' : '<span class="age">' + when(now - item.at) + '</span>') + '</div>' +
      (item.why ? '<p class="row-line">' + escape(item.why) + '</p>' : '') +
      '</article>').join('') + '</section>';
}

// The ask box. The question is stored on the page and Instinct answers it in the list right below,
// so the box says «خمس دقايق» instead of promising an instant reply it cannot give.
function renderAskBox({ viewKey = null, asked = null, questions = [], now = Date.now() } = {}) {
  const note = asked === '1' ? '<p class="sent ok">استلمت سؤالك، هرد خلال دقايق.</p>'
    : asked === 'slow' ? '<p class="sent">استنى نص دقيقة قبل سؤال تاني.</p>'
      : asked === 'empty' ? '<p class="sent">اكتب السؤال الأول.</p>' : '';
  const rows = questions.map((item) => '<article class="row qa">' +
    '<div class="row-top"><h3>' + escape(item.text) + '</h3>' +
    (Number.isFinite(item.at) ? '<span class="age">' + when(now - item.at) + '</span>' : '') + '</div>' +
    (item.answer
      ? '<p class="row-line answer">' + escape(item.answer.text) + '</p>'
      : '<p class="row-line">مستني الرد.</p>') +
    '</article>').join('');
  return '<section class="group"><h2>اسأل انستكنت</h2>' + note +
    '<form class="ask" method="post" action="/?instinct=ask">' +
    (viewKey ? '<input type="hidden" name="k" value="' + escape(viewKey) + '">' : '') +
    '<textarea name="q" rows="2" maxlength="400" required placeholder="أركز على إيه الأسبوع ده؟"></textarea>' +
    '<button type="submit">ابعت السؤال</button>' +
    '<p class="more">السؤال بيتسجل هنا، وانستكنت بيقراه ويرد في الصفحة دي. خد خمس دقايق — مش رد لحظي.</p>' +
    '</form>' + rows + '</section>';
}

const STYLE = `
:root{color-scheme:dark;--bg:#08090B;--card:#131519;--line:#22262D;--ink:#F3F5F8;--muted:#9BA3B0;--dim:#6B7280;--work:#6EA8FE;--review:#7BF36A;--wait:#FFC46B;--done:#8B93A1;--brand:#7BF36A}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,"Segoe UI",Tahoma,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--brand);text-decoration:none}
.wrap{max-width:44rem;margin:0 auto;padding:1.6rem 1.1rem 2.4rem}
.head{text-align:center;padding:.6rem 0 1.3rem}
.head h1{font-size:clamp(1.9rem,7vw,2.5rem);margin:0;letter-spacing:-.02em;font-weight:800}
.sub{margin:.5rem 0 0;font-size:.9rem;color:var(--muted)}
.sub b{color:var(--ink);font-weight:700}
.chip{display:inline-flex;align-items:center;gap:.4rem;margin-top:.7rem;padding:.35rem .8rem;border-radius:999px;font-size:.78rem;font-weight:700;background:#15181D;color:var(--muted);border:1px solid var(--line)}
.chip.fresh{background:rgba(123,243,106,.1);color:var(--review);border-color:rgba(123,243,106,.25)}
.chip.stale{background:rgba(255,196,107,.12);color:var(--wait);border-color:rgba(255,196,107,.3)}
.chip .led{width:.45rem;height:.45rem;border-radius:50%;background:currentColor}
.hero{display:grid;grid-template-columns:1fr 1fr;gap:.7rem;margin-bottom:.6rem}
.hero-card{background:var(--card);border:1px solid var(--line);border-radius:1.35rem;padding:1.15rem 1.1rem;display:flex;flex-direction:column;gap:.2rem;min-height:7.4rem;justify-content:space-between}
.hero-card.wait{border-color:rgba(255,196,107,.35);background:linear-gradient(180deg,rgba(255,196,107,.09),transparent 70%),var(--card)}
.hero-num{font-size:clamp(2.6rem,13vw,3.4rem);font-weight:800;line-height:1;letter-spacing:-.03em}
.hero-card.wait .hero-num{color:var(--wait)}
.hero-label{font-size:.95rem;color:var(--muted);font-weight:600}
.tally{margin:.2rem 0 1.6rem;text-align:center;font-size:.82rem;color:var(--dim)}
.tally b{color:var(--muted);font-weight:700}
.group{margin:0 0 1.6rem}
.group h2{display:flex;align-items:center;gap:.5rem;font-size:.86rem;font-weight:700;letter-spacing:.02em;color:var(--dim);margin:0 0 .7rem;padding:0 .2rem}
.group h2 span{margin-inline-start:auto;color:var(--dim);font-weight:600}
.row{background:var(--card);border:1px solid var(--line);border-radius:1.15rem;padding:1rem 1.05rem;margin-bottom:.6rem}
.row.waiting{border-color:rgba(255,196,107,.22)}
.row-top{display:flex;align-items:baseline;gap:.7rem;justify-content:space-between}
.row-top h3{margin:0;font-size:1.02rem;font-weight:700;line-height:1.45;letter-spacing:-.01em}
.age{font-size:.8rem;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.row-line{margin:.35rem 0 0;font-size:.87rem;color:var(--muted);line-height:1.55}
.row-line .sep{opacity:.5;margin:0 .35rem}
.state{font-weight:700}
.state.working{color:var(--work)}
.state.review{color:var(--review)}
.state.waiting{color:var(--wait)}
.state.done{color:var(--done)}
.state.queued{color:var(--dim)}
.row-actions{display:flex;align-items:center;gap:.5rem;margin-top:.75rem}
.row-actions form{margin:0}
.row-actions .chat{display:inline-flex;align-items:center;gap:.3rem;padding:.4rem .85rem;border-radius:999px;border:1px solid rgba(110,168,254,.35);background:rgba(110,168,254,.1);color:#A9CBFF;font-size:.82rem;font-weight:700}
.row-actions button{padding:.4rem .95rem;border-radius:999px;border:1px solid var(--line);background:#15181D;color:var(--muted);font:inherit;font-size:.82rem;font-weight:700;cursor:pointer}
.row-actions button:hover{color:var(--ink);border-color:#333A44}
.row-actions .copy{padding:.4rem .95rem;border-radius:999px;border:1px solid rgba(110,168,254,.35);background:rgba(110,168,254,.1);color:#A9CBFF;font:inherit;font-size:.82rem;font-weight:700;cursor:pointer}
.row-actions .copy.ask{border-color:var(--line);background:#15181D;color:var(--muted)}
.row-actions .copy.copied{border-color:rgba(123,243,106,.45);background:rgba(123,243,106,.12);color:var(--review)}
.private{margin:0 0 1.1rem;padding:.7rem .9rem;border-radius:.9rem;background:rgba(110,168,254,.08);border:1px solid rgba(110,168,254,.22);color:#A9CBFF;font-size:.8rem;line-height:1.6}
.empty{margin:0;padding:1rem 1.05rem;border:1px dashed var(--line);border-radius:1rem;color:var(--dim);font-size:.9rem}
.more{margin:.2rem .2rem 0;font-size:.8rem;color:var(--dim)}
.ask{background:var(--card);border:1px solid var(--line);border-radius:1.15rem;padding:1rem 1.05rem;display:flex;flex-direction:column;gap:.6rem}
.ask textarea{width:100%;resize:vertical;min-height:3.4rem;padding:.7rem .8rem;border-radius:.8rem;border:1px solid var(--line);background:#0E1013;color:var(--ink);font:inherit;font-size:.9rem;line-height:1.6}
.ask textarea::placeholder{color:var(--dim)}
.ask button{align-self:flex-start;padding:.5rem 1.1rem;border-radius:999px;border:1px solid rgba(123,243,106,.35);background:rgba(123,243,106,.12);color:var(--review);font:inherit;font-size:.85rem;font-weight:700;cursor:pointer}
.ask .more{margin:0}
.sent{margin:0 0 .6rem;padding:.6rem .8rem;border-radius:.8rem;background:rgba(255,196,107,.1);border:1px solid rgba(255,196,107,.25);color:#FFD9A0;font-size:.83rem}
.sent.ok{background:rgba(123,243,106,.1);border-color:rgba(123,243,106,.25);color:var(--review)}
.row-line.answer{color:var(--ink)}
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

export function renderInstinctPage(state, now = Date.now(), { detail = false, viewKey = null, asked = null, questions = [] } = {}) {
  const head = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#08090B">' +
    '<meta http-equiv="refresh" content="' + REFRESH_SECONDS + '">' +
    '<meta name="robots" content="noindex"><title>شغل انستكنت</title><style>' + STYLE + '</style></head><body><div class="wrap">';
  // The copy buttons are the only script on the site, and they exist only on the private view.
  const copyScript = detail ? '<script>' +
    '(function(){function fallback(v){var a=document.createElement("textarea");a.value=v;a.setAttribute("readonly","");' +
    'a.style.position="fixed";a.style.top="-1000px";document.body.appendChild(a);a.select();' +
    'try{document.execCommand("copy")}catch(e){}document.body.removeChild(a)}' +
    'document.addEventListener("click",function(event){var button=event.target.closest("button.copy");if(!button)return;' +
    'var text=button.getAttribute("data-copy")||"";var label=button.textContent;' +
    'function done(){button.textContent="اتنسخ ✓";button.classList.add("copied");' +
    'setTimeout(function(){button.textContent=label;button.classList.remove("copied")},1600)}' +
    'if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done,function(){fallback(text);done()})}' +
    'else{fallback(text);done()}})})();' +
    '</script>' : '';
  // On the private view the refresh link reloads the current URL, so the key rides along and the
  // detail does not silently fall back to the counts-only page.
  const foot = '<div class="foot"><a href="' + (detail ? '' : '/?section=instinct') + '">تحديث</a><a href="/?section=overview">مساحة العمل</a></div>' +
    '<p class="fine">الصفحة بتسأل السيرفر عن التقرير كل دقيقة، والسيرفر بيعرض آخر تقرير وصل من انستكنت. وقت آخر تقرير مكتوب فوق — لو قديم، يبقى الشغل اللي بعده مش ظاهر هنا.</p></div>' + copyScript + '</body></html>';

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
  // The running figure is the number of agents that produced work in the last few minutes, which
  // is true whether or not the work belongs to a todo. Without that figure the page shows the
  // tasks it knows are in progress, and says which of the two it is showing.
  const hasRunning = typeof state.runningAgents === 'number';
  const running = hasRunning ? state.runningAgents : state.tasks.filter((task) => task.status === 'working' || task.status === 'review').length;
  const runningLabel = hasRunning ? 'وكلاء شغالين دلوقتي' : 'شغال عليه';
  const waiting = state.tasks.filter((task) => task.status === 'waiting');
  const working = state.tasks.filter((task) => task.status === 'working' || task.status === 'review');
  const queued = state.tasks.filter((task) => task.status === 'queued');
  const done = state.tasks.filter((task) => task.status === 'done');

  return head +
    '<header class="head"><h1>شغل انستكنت</h1>' +
    '<p class="sub">آخر تقرير <b>' + clock(state.generatedAt) + '</b> · قبل ' + ago(age) + '</p>' + chip + '</header>' +
    alert +
    (detail ? '<p class="private">دي النسخة التفصيلية، واللينك ده ليك لوحدك. أي حد يفتح الصفحة من غير اللينك بيشوف الأعداد بس.</p>' : '') +
    '<section class="hero">' +
    '<div class="hero-card"><span class="hero-num">' + ar(running) + '</span><span class="hero-label">' + runningLabel + '</span></div>' +
    '<div class="hero-card wait"><span class="hero-num">' + ar(waiting.length) + '</span><span class="hero-label">مستني ردك</span></div>' +
    '</section>' +
    '<p class="tally">الإجمالي <b>' + ar(state.total) + '</b> · شغال <b>' + ar(working.length) + '</b> · مستني ردك <b>' +
    ar(waiting.length) + '</b>' + (queued.length ? ' · مستني دوره <b>' + ar(queued.length) + '</b>' : '') +
    ' · خلص <b>' + ar(done.length) + '</b>' +
    (state.runningAgents === null || state.runningAgents === undefined ? '' : ' · وكلاء شغالين <b>' + ar(state.runningAgents) + '</b>') +
    '</p>' +
    (state.total === 0 ? '<p class="empty">التقرير وصل فاضي: مفيش شغل مفتوح ولا حاجة خلصت النهاردة.</p>' : '') +
    (detail ? renderRecommendations(state.recommendations ?? [], now) : '') +
    (detail ? renderAskBox({ viewKey, asked, questions, now }) : '') +
    renderGroup('مستني ردك', waiting, detail, now) +
    renderGroup('شغال عليه', working, detail, now) +
    renderGroup('مفتوح — مستني دوره', queued, detail, now) +
    renderDone(done, detail) +
    foot;
}

// A quiet pointer from the workspace overview to the full page.
export function renderInstinctLink() {
  return '<section class="panel"><div class="panel-heading"><div><h2>شغل انستكنت</h2>' +
    '<p>صفحة لوحدها فيها اللي شغال دلوقتي، واللي مستني ردك، واللي خلص النهاردة.</p></div>' +
    '<a class="button primary" href="/?section=instinct">افتح الصفحة</a></div></section>';
}
