import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { escape, href } from './html.mjs';

// The ideas page: a window onto the DRVO – Messenger Ideas sheet.
//
// The sheet stays the source of truth and this file never touches it. The rows arrive as one
// small JSON document pushed by whoever wrote them (the ideas agent), and this page renders
// exactly what arrived plus when it arrived. Nothing here is invented: if the rows are old the
// page says how old, and if nothing ever arrived the page says that instead of showing zeros.
//
// The page is behind the same private view key as the monitor page, and it is rendered on the
// server: the filters and the search are plain links and a plain GET form, so the page works
// with no JavaScript at all and every state of it can be checked with a single request.
export const IDEAS_MAX_BODY = 512 * 1024;
export const IDEAS_MAX_ROWS = 2000;
export const IDEAS_RENDER_LIMIT = 600;
const MAX_FIELD = 4000;
const MAX_QUERY = 200;
const REFRESH_NOTE_HOURS = 48;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const clean = (value, limit = MAX_FIELD) =>
  typeof value === 'string' ? value.replace(CONTROL, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, limit) : '';

// ---------------------------------------------------------------- sheet columns
// The sheet is written by another agent and its columns move: the keywords column is being added
// while this page is built. So every field is matched by header name, in Arabic or English, and a
// row that is missing a column simply renders without it. A column nobody recognises is ignored
// rather than guessed at.
const FIELDS = {
  id: ['المعرف', 'المعرّف', 'id'],
  date: ['التاريخ', 'date'],
  source: ['المصدر', 'المصدر (الرابط/العنوان)', 'الرابط', 'link', 'source', 'url'],
  title: ['العنوان', 'title'],
  summary: ['الملخص', 'التحليل', 'summary'],
  category: ['الفئة', 'الكاتيجوري', 'category'],
  project: ['المشروع المقترح', 'project'],
  takeaway: ['الخلاصة المشتركة', 'الخلاصة', 'takeaway'],
  tasks: ['مهام قابلة للتنفيذ', 'المهام', 'tasks'],
  priority: ['الأولوية', 'priority'],
  status: ['الحالة', 'status'],
  analysis: ['رابط التحليل', 'analysis'],
  muse: ['رد ميوز', 'رد Muse', 'إجابة ميوز', 'رد ميوز على الفيديو', 'muse', 'muse_answer'],
  museLink: ['رابط المحادثة', 'رابط محادثة ميوز', 'رابط محادثة Muse', 'muse_link', 'conversation'],
  keywords: ['كلمات مفتاحية', 'الكلمات المفتاحية', 'كلمات مفتاحية ومرادفات', 'مرادفات', 'keywords', 'synonyms'],
};

const ARABIC_DIACRITICS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/g;

// Arabic is written with optional marks and with letters that people type four different ways.
// Folding them is what lets «أفكار» meet «فكرة» and «الذكاء» meet «ذكاء».
export function normalizeArabic(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(ARABIC_DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ء/g, '')
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

// Words that carry no meaning in a search: they are dropped so «أفكار تجمع الـ AI في شات واحد»
// is searched as «افكار تجمع ai شات واحد».
const STOP = new Set([
  'في', 'من', 'علي', 'الى', 'عن', 'او', 'و', 'ثم', 'قد', 'كل', 'بعد', 'قبل', 'مع', 'هذا', 'هذه',
  'ده', 'دي', 'هو', 'هي', 'هم', 'انا', 'انت', 'ال', 'يا', 'ان', 'اذا', 'لو', 'كان', 'كانت', 'بس',
  'the', 'and', 'of', 'in', 'to', 'for', 'with', 'a', 'an', 'is', 'on', 'at', 'it', 'that', 'this',
  'are', 'be', 'or', 'how', 'what', 'about', 'into', 'from',
]);

export function tokenize(value) {
  const folded = normalizeArabic(value).replace(/[^\p{L}\p{N}]+/gu, ' ');
  const tokens = [];
  for (let token of folded.split(' ')) {
    if (token === '') continue;
    // The Arabic definite article is written as a prefix on the word itself.
    if (/^ال[\u0600-\u06ff]{2,}$/.test(token)) token = token.slice(2);
    if (token.length < 2 && !/\d/.test(token)) continue;
    if (STOP.has(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

// A small static dictionary, not a model: the Arabic and English words people actually use for
// the same idea. The per-row keywords column is the real expansion — this only keeps the search
// useful on the rows that were written before that column existed.
const SYNONYM_GROUPS = [
  ['ai', 'ذكاء', 'اصطناعي', 'llm', 'gpt', 'agent', 'agents', 'وكيل', 'وكلاء', 'بوت'],
  ['chat', 'شات', 'محادثه', 'دردشه', 'مساعد', 'assistant', 'chatbot'],
  ['idea', 'فكره', 'افكار', 'فكر', 'concept', 'ideas'],
  ['design', 'تصميم', 'واجهه', 'ux', 'ui', 'interface'],
  ['automation', 'اتمته', 'اوتوميشن', 'workflow'],
  ['marketing', 'تسويق', 'محتوي', 'content', 'سوشيال'],
  ['engineering', 'هندسه', 'كود', 'code', 'برمجه', 'تطوير', 'developer'],
  ['video', 'فيديو', 'ريل', 'ريلز', 'reel', 'reels'],
  ['booking', 'حجز', 'مواعيد', 'reservation'],
  ['payment', 'دفع', 'مدفوعات', 'فواتير', 'invoice', 'checkout'],
  ['data', 'بيانات', 'داتا', 'database', 'قاعده'],
];

const SYNONYM_INDEX = (() => {
  const index = new Map();
  for (const group of SYNONYM_GROUPS) {
    const members = [...new Set(group.flatMap((word) => tokenize(word)))];
    for (const member of members) {
      const current = index.get(member) ?? new Set();
      for (const other of members) current.add(other);
      index.set(member, current);
    }
  }
  return index;
})();

// The fields a query is matched against, and how much each one is worth. A hit in the row's own
// keywords is worth more than a hit in prose, because those keywords were written for searching.
const WEIGHTS = { keywords: 5, title: 4, category: 3, summary: 3, project: 2, muse: 2, takeaway: 1.5, tasks: 1.5, source: 1 };
const PHRASE_BONUS = 6;
const SYNONYM_FACTOR = 0.7;

const firstUrl = (value) => {
  const match = String(value ?? '').match(/https?:\/\/[^\s<>"')]+/);
  return match ? match[0] : '';
};

// A date that came back from the sheet as a serial number (46379) is a real date, not a number.
const sheetDate = (value) => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 90000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000).toISOString().slice(0, 10);
  }
  const text = clean(typeof value === 'number' ? String(value) : value, 40);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  if (/^\d{5}$/.test(text)) return sheetDate(Number(text));
  return text;
};

const headerKey = (value) => normalizeArabic(String(value ?? '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const ALIASES = new Map();
for (const [field, names] of Object.entries(FIELDS)) {
  for (const name of names) {
    const key = headerKey(name);
    if (!ALIASES.has(key)) ALIASES.set(key, field);
  }
}
const fieldFor = (header) => ALIASES.get(headerKey(header)) ?? null;

function normalizeRow(raw) {
  const row = {
    id: '', date: '', source: '', sourceUrl: '', title: '', summary: '', category: '', project: '',
    takeaway: '', tasks: '', priority: '', status: '', analysis: '', analysisUrl: '', muse: '', museLink: '', keywords: '',
  };
  for (const [header, value] of Object.entries(raw ?? {})) {
    const field = fieldFor(header);
    if (!field) continue;
    row[field] = field === 'date' ? sheetDate(value) : clean(value);
  }
  row.sourceUrl = firstUrl(row.source);
  // Column K is the Muse conversation on the rows that were analysed, and a plain note on the rows
  // whose source could not be opened. A note is shown as a note: never as a link that goes nowhere.
  const analysisUrl = firstUrl(row.analysis);
  row.analysisUrl = analysisUrl;
  row.museLink = firstUrl(row.museLink) || analysisUrl;
  row.title = row.title || headline(row.summary) || row.id;
  return row;
}

const rowIsEmpty = (row) => row.id === '' && row.summary === '' && row.source === '' && row.title === '';

// The sheet has no title column: the headline of a card is the first clause of the analysis, which
// is how the rows are actually written ("ريل يقدّم مهارة …: ثم التفاصيل"). Nothing is invented and
// an explicit title column, if one is ever added, wins over this.
const headline = (summary) => {
  const clause = String(summary).split(/[:：،—–]/)[0].trim();
  const text = clause.length >= 24 ? clause : String(summary);
  return text.length > 110 ? text.slice(0, 108).trim() + '…' : text;
};

// Two shapes are accepted, so the sender does not have to reshape anything by hand:
//   {generated_at, rows:[{column: value, …}, …]}          rows keyed by their sheet header
//   {generated_at, header:[…], rows:[[…], …]}             the raw grid a sheet read returns
export function parseIdeasState(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const generatedAt = typeof data.generated_at === 'string' ? Date.parse(data.generated_at) : NaN;
  if (!Number.isFinite(generatedAt)) return null;
  if (!Array.isArray(data.rows)) return null;
  const header = Array.isArray(data.header) ? data.header.map((value) => String(value ?? '')) : null;
  if (header && data.rows.some((row) => Array.isArray(row) && row.length > header.length + 16)) return null;
  const rows = [];
  for (const item of data.rows) {
    let raw;
    if (Array.isArray(item)) {
      if (!header) return null;
      raw = {};
      for (let index = 0; index < header.length; index += 1) {
        if (header[index] !== '') raw[header[index]] = item[index] ?? '';
      }
    } else if (item && typeof item === 'object') {
      raw = item;
    } else {
      return null;
    }
    const row = normalizeRow(raw);
    if (rowIsEmpty(row)) continue;
    rows.push(row);
    if (rows.length > IDEAS_MAX_ROWS) return null;
  }
  const source = clean(data.source, 120);
  return { generatedAt, rows, source };
}

// ---------------------------------------------------------------- search
const fieldTokens = (row) => {
  const fields = {};
  for (const field of Object.keys(WEIGHTS)) fields[field] = new Set(tokenize(row[field]));
  return fields;
};

const matches = (token, tokens) => {
  if (tokens.has(token)) return 'exact';
  if (token.length >= 4) {
    for (const candidate of tokens) {
      if (candidate.startsWith(token) || (candidate.length >= 4 && token.startsWith(candidate))) return 'exact';
    }
  }
  return null;
};

// How well one row answers the query.
//
// Two things make a search feel right on a small set of rows. The first is that a word which is in
// almost every row ("AI" is in half of this sheet) says almost nothing, so a token is weighted by
// how rare it is across the rows being searched. The second is that the row has to clear a bar
// relative to the best row: a query with five words should not return every row that shares one
// common word with it.
const RARITY_FLOOR = 0.75;
const RELATIVE_CUTOFF = 0.3;

const rowMatches = (token, fields) => {
  const expanded = SYNONYM_INDEX.get(token) ?? new Set();
  for (const tokens of Object.values(fields)) {
    if (tokens.size === 0) continue;
    if (matches(token, tokens)) return true;
    for (const synonym of expanded) {
      if (synonym !== token && matches(synonym, tokens)) return true;
    }
  }
  return false;
};

// The weight of the best field this token lands in, exact hits before dictionary hits.
export function fieldScore(token, fields) {
  const expanded = SYNONYM_INDEX.get(token) ?? new Set();
  let best = 0;
  for (const [field, weight] of Object.entries(WEIGHTS)) {
    const tokens = fields[field];
    if (tokens.size === 0) continue;
    if (matches(token, tokens)) {
      if (weight > best) best = weight;
      continue;
    }
    for (const synonym of expanded) {
      if (synonym !== token && matches(synonym, tokens)) {
        if (weight * SYNONYM_FACTOR > best) best = weight * SYNONYM_FACTOR;
        break;
      }
    }
  }
  return best;
}

export function searchRows(rows, query) {
  const text = clean(query, MAX_QUERY);
  const queryTokens = [...new Set(tokenize(text))];
  if (queryTokens.length === 0) return null;
  const phrase = normalizeArabic(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const fields = rows.map(fieldTokens);
  const total = rows.length || 1;
  // A token that is in almost every row cannot separate anything, so it is not scored at all.
  const tokens = queryTokens.filter((token) => {
    const seen = fields.reduce((count, row) => count + (rowMatches(token, row) ? 1 : 0), 0);
    return seen / total <= RARITY_FLOOR;
  });
  const rarity = new Map();
  for (const token of tokens) {
    const seen = Math.max(1, fields.reduce((count, row) => count + (rowMatches(token, row) ? 1 : 0), 0));
    rarity.set(token, Math.log(1 + total / seen));
  }
  // A query of three words or more has to match in more than one of them: otherwise a single
  // common word drags in rows that have nothing to do with the rest of the sentence.
  const required = tokens.length >= 3 ? 2 : 1;
  const scored = [];
  rows.forEach((row, index) => {
    let score = 0;
    let hit = 0;
    for (const token of tokens) {
      const weight = fieldScore(token, fields[index]);
      if (weight > 0) hit += 1;
      score += weight * rarity.get(token);
    }
    if (hit < required) return;
    if (score > 0 && phrase.length >= 8) {
      const haystack = normalizeArabic([row.title, row.summary, row.keywords, row.muse, row.category].join(' '))
        .replace(/[^\p{L}\p{N}]+/gu, ' ');
      if (haystack.includes(phrase)) score += PHRASE_BONUS;
    }
    if (score > 0) scored.push({ row, score });
  });
  if (scored.length === 0) return [];
  scored.sort((left, right) => right.score - left.score ||
    String(right.row.date).localeCompare(String(left.row.date)) ||
    String(right.row.id).localeCompare(String(left.row.id)));
  const bar = scored[0].score * RELATIVE_CUTOFF;
  return scored.filter((entry) => entry.score >= bar).map((entry) => entry.row);
}

// What he can act on comes first: an idea that is ready or being analysed, then the rest, and the
// rows whose source could not be opened last — they are a record of a failure, not an idea.
const STATUS_RANK = { 'جاهز': 0, 'تحليل': 1, 'جديد': 2, 'تم': 3, 'متعذر': 4 };
const rank = (row) => STATUS_RANK[row.status] ?? 2;
const byDate = (left, right) => rank(left) - rank(right) ||
  String(right.date).localeCompare(String(left.date)) ||
  String(right.id).localeCompare(String(left.id));

const unique = (values) => [...new Set(values.filter((value) => value !== ''))];

// ---------------------------------------------------------------- state
export function createIdeasState({ now = Date.now, store = null } = {}) {
  let snapshot = null;
  let receivedAt = null;
  const saved = store && typeof store.read === 'function' ? store.read() : null;
  if (saved && typeof saved === 'object' && Number.isFinite(saved.generatedAt) && Array.isArray(saved.rows)) {
    snapshot = { generatedAt: saved.generatedAt, rows: saved.rows, source: saved.source ?? '' };
    receivedAt = Number.isFinite(saved.receivedAt) ? saved.receivedAt : null;
  }
  let lastWriteError = null;
  return {
    accept(raw) {
      const parsed = parseIdeasState(raw);
      if (!parsed) return false;
      snapshot = parsed;
      receivedAt = now();
      if (store && typeof store.write === 'function') {
        try {
          store.write({ generatedAt: parsed.generatedAt, source: parsed.source, receivedAt, rows: parsed.rows });
          lastWriteError = null;
        } catch (error) {
          lastWriteError = String(error?.code || error?.message || error);
        }
      }
      return true;
    },
    // What the page renders: the rows, the day they were written, and when they last arrived.
    read() {
      if (!snapshot) return null;
      return {
        generatedAt: snapshot.generatedAt,
        receivedAt,
        source: snapshot.source,
        rows: snapshot.rows,
        total: snapshot.rows.length,
        categories: unique(snapshot.rows.map((row) => row.category)),
        priorities: unique(snapshot.rows.map((row) => row.priority)),
        statuses: unique(snapshot.rows.map((row) => row.status)),
        writable: store ? lastWriteError === null : false,
        writeError: lastWriteError,
      };
    },
  };
}

// ---------------------------------------------------------------- page
const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
const ar = (value) => String(value).replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)]);
const CLOCK = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });
const clock = (at) => (Number.isFinite(at) ? CLOCK.format(new Date(at)) : '');

function ago(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'دلوقتي';
  if (minutes < 60) return minutes === 1 ? 'دقيقة' : minutes === 2 ? 'دقيقتين' : ar(minutes) + (minutes <= 10 ? ' دقايق' : ' دقيقة');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? 'ساعة' : hours === 2 ? 'ساعتين' : ar(hours) + ' ساعات';
  const days = Math.floor(hours / 24);
  return days === 1 ? 'يوم' : days === 2 ? 'يومين' : ar(days) + ' يوم';
}

const DAY = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'long' });
// A date that arrived as YYYY-MM-DD is shown the way it is written in Arabic; anything else is
// shown as it came, because a guess at a format would be a wrong date on the card.
const arabicDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const at = Date.parse(value + 'T12:00:00Z');
  return Number.isFinite(at) ? DAY.format(new Date(at)) : value;
};

const PRIORITY_CLASS = { 'عالية': 'high', 'متوسطة': 'mid', 'منخفضة': 'low' };
const STATUS_CLASS = { 'جاهز': 'ready', 'تحليل': 'working', 'جديد': 'new', 'تم': 'done', 'متعذر': 'blocked' };

const query = (params) => {
  const search = new URLSearchParams();
  search.set('section', 'ideas');
  for (const [name, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') search.set(name, value);
  }
  return '/?' + search.toString().replace(/\+/g, '%20');
};

function renderChips({ label, values, selected, params, viewKey, counts }) {
  if (values.length === 0) return '';
  const chip = (value, text, active) => '<a class="chip' + (active ? ' on' : '') + '" href="' +
    escape(query({ ...params, k: viewKey, page: null, [label.field]: value })) + '">' + escape(text) + '</a>';
  return '<div class="chips" role="group" aria-label="' + escape(label.title) + '">' +
    '<span class="chips-label">' + escape(label.title) + '</span>' +
    chip('', 'الكل', selected === '') +
    values.map((value) => chip(value, counts ? value + ' (' + ar(counts.get(value) ?? 0) + ')' : value, selected === value)).join('') +
    '</div>';
}

function bodyText(row) {
  if (row.summary === '') return '';
  const title = row.title.replace(/…$/, '').trim();
  if (title !== '' && row.summary.startsWith(title)) {
    return row.summary.slice(title.length).replace(/^[\s:：،—–-]+/, '').trim();
  }
  return row.summary;
}

function renderCard(row, index) {
  const links = [];
  if (row.sourceUrl) links.push('<a class="open" href="' + href(row.sourceUrl) + '" rel="noreferrer">افتح الريل</a>');
  if (row.museLink) links.push('<a class="open muse" href="' + href(row.museLink) + '" rel="noreferrer">محادثة ميوز</a>');
  else if (row.analysis) links.push('<a class="open muse" href="' + href(row.analysis) + '" rel="noreferrer">التحليل</a>');
  const meta = [
    row.category ? '<span class="tag">' + escape(row.category) + '</span>' : '',
    row.priority ? '<span class="tag pri ' + (PRIORITY_CLASS[row.priority] ?? '') + '">' + escape(row.priority) + '</span>' : '',
    row.status ? '<span class="tag st ' + (STATUS_CLASS[row.status] ?? '') + '">' + escape(row.status) + '</span>' : '',
    row.date ? '<span class="tag date">' + escape(arabicDate(row.date)) + '</span>' : '',
  ].filter(Boolean).join('');
  const block = (title, text, className = '') => (text
    ? '<div class="block ' + className + '"><h4>' + escape(title) + '</h4><p>' + escape(text) + '</p></div>' : '');
  return '<article class="idea" id="idea-' + (index + 1) + '">' +
    '<div class="idea-top"><h3>' + escape(row.title || row.id || 'فكرة') + '</h3>' +
    (row.id ? '<span class="ref">' + escape(row.id) + '</span>' : '') + '</div>' +
    (meta ? '<div class="tags">' + meta + '</div>' : '') +
    block('الملخص', bodyText(row)) +
    block('رد ميوز', row.muse, 'muse-answer') +
    block('الخلاصة', row.takeaway) +
    block('مهام قابلة للتنفيذ', row.tasks) +
    block('المشروع المقترح', row.project, 'project') +
    (row.analysisUrl === '' && row.analysis !== '' ? block('ملاحظة التحليل', row.analysis, 'analysis-note') : '') +
    (links.length ? '<div class="idea-actions">' + links.join('') + '</div>' : '') +
    '</article>';
}

const STYLE = `
:root{color-scheme:dark;--bg:#08090B;--card:#131519;--line:#22262D;--ink:#F3F5F8;--muted:#9BA3B0;--dim:#6B7280;--work:#6EA8FE;--review:#7BF36A;--wait:#FFC46B;--done:#8B93A1;--brand:#7BF36A}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,"Segoe UI",Tahoma,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--brand);text-decoration:none}
.wrap{max-width:48rem;margin:0 auto;padding:1.6rem 1.1rem 2.6rem}
.head{text-align:center;padding:.5rem 0 1.1rem}
.head h1{font-size:clamp(1.8rem,6.5vw,2.3rem);margin:0;letter-spacing:-.02em;font-weight:800}
.sub{margin:.5rem 0 0;font-size:.9rem;color:var(--muted)}
.sub b{color:var(--ink);font-weight:700}
.chip{display:inline-flex;align-items:center;gap:.4rem;padding:.35rem .8rem;border-radius:999px;font-size:.78rem;font-weight:700;background:#15181D;color:var(--muted);border:1px solid var(--line)}
.chip.fresh{background:rgba(123,243,106,.1);color:var(--review);border-color:rgba(123,243,106,.25)}
.chip.stale{background:rgba(255,196,107,.12);color:var(--wait);border-color:rgba(255,196,107,.3)}
.chip .led{width:.45rem;height:.45rem;border-radius:50%;background:currentColor}
.search{background:var(--card);border:1px solid var(--line);border-radius:1.2rem;padding:.9rem;margin:0 0 .9rem;display:flex;flex-direction:column;gap:.6rem}
.search input[type=search]{width:100%;padding:.75rem .85rem;border-radius:.8rem;border:1px solid var(--line);background:#0E1013;color:var(--ink);font:inherit;font-size:.95rem}
.search input[type=search]::placeholder{color:var(--dim)}
.search-row{display:flex;gap:.5rem;flex-wrap:wrap}
.search-row button{flex:1 1 8rem;padding:.6rem 1rem;border-radius:999px;border:1px solid rgba(123,243,106,.35);background:rgba(123,243,106,.12);color:var(--review);font:inherit;font-size:.9rem;font-weight:700;cursor:pointer}
.search-row a{display:inline-flex;align-items:center;justify-content:center;padding:.6rem 1rem;border-radius:999px;border:1px solid var(--line);color:var(--muted);font-size:.88rem}
.chips{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;margin:0 0 .55rem}
.chips-label{font-size:.76rem;color:var(--dim);font-weight:700;margin-inline-end:.15rem}
.chips .chip{font-weight:600;font-size:.78rem}
.chips .chip.on{background:rgba(110,168,254,.14);border-color:rgba(110,168,254,.4);color:#A9CBFF}
.tally{margin:.4rem 0 1.2rem;font-size:.82rem;color:var(--dim);text-align:center}
.tally b{color:var(--muted);font-weight:700}
.idea{background:var(--card);border:1px solid var(--line);border-radius:1.15rem;padding:1rem 1.05rem;margin-bottom:.7rem}
.idea-top{display:flex;align-items:baseline;gap:.7rem;justify-content:space-between}
.idea-top h3{margin:0;font-size:1rem;font-weight:700;line-height:1.5;letter-spacing:-.01em}
.ref{font-size:.72rem;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.tags{display:flex;flex-wrap:wrap;gap:.35rem;margin:.55rem 0 0}
.tag{font-size:.72rem;font-weight:700;padding:.2rem .55rem;border-radius:999px;background:#15181D;border:1px solid var(--line);color:var(--muted)}
.tag.pri.high{color:var(--wait);border-color:rgba(255,196,107,.35)}
.tag.pri.mid{color:#A9CBFF;border-color:rgba(110,168,254,.3)}
.tag.st.ready{color:var(--review);border-color:rgba(123,243,106,.3)}
.tag.st.working{color:var(--work);border-color:rgba(110,168,254,.3)}
.tag.st.blocked{color:var(--dim)}
.tag.date{color:var(--dim)}
.block{margin:.75rem 0 0}
.block h4{margin:0 0 .2rem;font-size:.74rem;font-weight:700;color:var(--dim);letter-spacing:.02em}
.block p{margin:0;font-size:.88rem;color:var(--muted);line-height:1.65}
.block.muse-answer p{color:var(--ink)}
.block.muse-answer{border-inline-start:2px solid rgba(123,243,106,.35);padding-inline-start:.7rem}
.block.project p{color:#A9CBFF}
.idea-actions{display:flex;flex-wrap:wrap;gap:.45rem;margin-top:.85rem}
.idea-actions .open{display:inline-flex;align-items:center;padding:.4rem .9rem;border-radius:999px;border:1px solid rgba(110,168,254,.35);background:rgba(110,168,254,.1);color:#A9CBFF;font-size:.8rem;font-weight:700}
.idea-actions .open.muse{border-color:rgba(123,243,106,.35);background:rgba(123,243,106,.1);color:var(--review)}
.alert{margin:0 0 1.2rem;padding:.9rem 1.05rem;border-radius:1rem;background:rgba(255,196,107,.1);border:1px solid rgba(255,196,107,.28);color:#FFD9A0;font-size:.88rem;line-height:1.6}
.empty{margin:0;padding:1.2rem 1.05rem;border:1px dashed var(--line);border-radius:1rem;color:var(--dim);font-size:.9rem;text-align:center}
.locked{background:var(--card);border:1px solid var(--line);border-radius:1.35rem;padding:1.6rem 1.2rem;text-align:center}
.locked h2{margin:.2rem 0 .5rem;font-size:1.1rem}
.locked p{margin:0;color:var(--muted);font-size:.9rem}
.foot{margin-top:1.8rem;padding-top:1.1rem;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:.6rem;justify-content:space-between;align-items:center}
.foot a{display:inline-flex;align-items:center;gap:.35rem;font-size:.85rem;padding:.5rem .9rem;border-radius:999px;border:1px solid var(--line);color:var(--ink);background:var(--card)}
.fine{margin:.9rem 0 0;font-size:.76rem;color:var(--dim);line-height:1.7}
@media(min-width:760px){.wrap{padding-top:2.2rem}}
`;

export function renderIdeasPage(state, now = Date.now(), { detail = false, viewKey = null, q = '', category = '', priority = '', status = '' } = {}) {
  const head = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#08090B">' +
    '<meta name="robots" content="noindex"><title>أفكار DRVO</title><style>' + STYLE + '</style></head><body><div class="wrap">';
  const foot = '<div class="foot"><a href="' + escape(query({ k: viewKey })) + '">تحديث</a>' +
    '<a href="/?section=instinct">شغل انستكنت</a><a href="/?section=overview">مساحة العمل</a></div>' +
    '<p class="fine">الصفحة دي بتعرض اللي اتكتب في شيت «DRVO – Messenger Ideas». مفيش حاجة بتتكتب من هنا، واللي مش في الشيت مش هيظهر فيها.</p></div></body></html>';

  // Without the key or the cookie the page is not a smaller version of itself: it holds no rows
  // at all, so a public visitor cannot read the ideas out of the HTML.
  if (!detail) {
    return head + '<header class="head"><h1>أفكار DRVO</h1><p class="sub">كل ريل بيوصل، وتحليله، وفكرته</p></header>' +
      '<div class="locked"><h2>الصفحة دي بتفتح باللينك اللي فيه المفتاح</h2>' +
      '<p>نفس مفتاح صفحة شغل انستكنت. افتح اللينك اللي فيه المفتاح مرة واحدة، وبعدها الصفحة بتفتح عادي على الجهاز ده.</p></div>' + foot;
  }
  if (!state) {
    return head + '<header class="head"><h1>أفكار DRVO</h1><p class="sub">لسه مفيش داتا وصلت من الشيت</p></header>' +
      '<div class="empty">الصفحة دي بتعرض الأفكار اللي بتتكتب في الشيت. لسه مفيش دفعة وصلت، فمفيش حاجة تتعرض — ومش هنحط أفكار من عندنا.</div>' + foot;
  }

  const age = Math.max(0, now - state.generatedAt);
  const stale = age >= REFRESH_NOTE_HOURS * 60 * 60 * 1000;
  const chip = stale ? '<span class="chip stale">البيانات قديمة</span>'
    : '<span class="chip fresh"><span class="led"></span>آخر تحديث قبل ' + ago(age) + '</span>';

  const params = { q, cat: category, pri: priority, st: status };
  const categoryCounts = new Map();
  for (const row of state.rows) if (row.category) categoryCounts.set(row.category, (categoryCounts.get(row.category) ?? 0) + 1);
  const filtered = state.rows.filter((row) =>
    (category === '' || row.category === category) &&
    (priority === '' || row.priority === priority) &&
    (status === '' || row.status === status));
  const searched = searchRows(filtered, q);
  const rows = (searched ?? [...filtered].sort(byDate)).slice(0, IDEAS_RENDER_LIMIT);
  const shown = rows.length;

  const searchForm = '<form class="search" method="get" action="/">' +
    '<input type="hidden" name="section" value="ideas">' +
    (viewKey ? '<input type="hidden" name="k" value="' + escape(viewKey) + '">' : '') +
    (category ? '<input type="hidden" name="cat" value="' + escape(category) + '">' : '') +
    (priority ? '<input type="hidden" name="pri" value="' + escape(priority) + '">' : '') +
    (status ? '<input type="hidden" name="st" value="' + escape(status) + '">' : '') +
    '<input type="search" name="q" value="' + escape(clean(q, MAX_QUERY)) + '" placeholder="اكتب بالعربي أو الإنجليزي: أفكار تجمع الـ AI في شات واحد" aria-label="ابحث في الأفكار">' +
    '<div class="search-row"><button type="submit">دوّر</button>' +
    (q !== '' || category !== '' || priority !== '' || status !== '' ? '<a href="' + escape(query({ k: viewKey })) + '">امسح الفلاتر</a>' : '') +
    '</div></form>';

  const chips = renderChips({ label: { field: 'cat', title: 'الفئة' }, values: state.categories, selected: category, params, viewKey, counts: categoryCounts }) +
    renderChips({ label: { field: 'pri', title: 'الأولوية' }, values: state.priorities, selected: priority, params, viewKey }) +
    renderChips({ label: { field: 'st', title: 'الحالة' }, values: state.statuses, selected: status, params, viewKey });

  const searching = searched !== null;
  const tally = searching
    ? 'لقيت <b>' + ar(searched.length) + '</b> فكرة لـ «' + escape(clean(q, MAX_QUERY)) + '»' + (shown < searched.length ? ' — بتعرض أول ' + ar(shown) : '')
    : 'إجمالي <b>' + ar(filtered.length) + '</b> فكرة' + (shown < filtered.length ? ' — بتعرض أول ' + ar(shown) : '');

  const alert = stale
    ? '<p class="alert">آخر دفعة من الشيت كانت قبل ' + ago(age) + ' (' + clock(state.generatedAt) + '). أي فكرة اتكتبت بعد كده مش ظاهرة هنا.</p>'
    : '';

  return head + '<header class="head"><h1>أفكار DRVO</h1>' +
    '<p class="sub">آخر دفعة من الشيت <b>' + clock(state.generatedAt) + '</b> · ' + ar(state.total) + ' فكرة</p>' + chip + '</header>' +
    alert + searchForm + chips + '<p class="tally">' + tally + '</p>' +
    (rows.length === 0
      ? '<p class="empty">' + (searching ? 'مفيش فكرة فيها الكلام ده. جرّب كلمة أقل أو بالإنجليزي.' : 'مفيش أفكار مطابقة للفلتر ده.') + '</p>'
      : rows.map(renderCard).join('')) + foot;
}

// A quiet pointer from the workspace overview to the page.
export function renderIdeasLink() {
  return '<section class="panel"><div class="panel-heading"><div><h2>أفكار DRVO</h2>' +
    '<p>كل ريل بيوصل من ماسنجر أو تليجرام، وتحليله، وفكرته — بفلتر وبحث.</p></div>' +
    '<a class="button primary" href="/?section=ideas">افتح الأفكار</a></div></section>';
}
