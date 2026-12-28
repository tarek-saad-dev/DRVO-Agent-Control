import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createControlPlane } from '../../central/server.mjs';
import { createIdeasState, normalizeArabic, parseIdeasState, searchRows, tokenize } from '../../central/ideas.mjs';

const deviceToken = 'd'.repeat(64);
const viewToken = 'v'.repeat(64);
const instinctToken = 'i'.repeat(48);
const viewKey = 'k'.repeat(48);
const instinctTokenHash = createHash('sha256').update(instinctToken).digest('hex');
const instinctViewHash = createHash('sha256').update(viewKey).digest('hex');

const HEADER = ['المعرّف', 'التاريخ', 'المصدر (الرابط/العنوان)', 'الملخص', 'الفئة', 'المشروع المقترح',
  'الخلاصة المشتركة', 'مهام قابلة للتنفيذ', 'الأولوية', 'الحالة', 'رابط التحليل'];

const GRID = [
  HEADER,
  ['DRVO-MI-0001', 46379, 'https://www.facebook.com/reel/1/ (وصل كمان كرابط مشاركة: https://www.facebook.com/share/r/1/ — نفس الفيديو)',
    'ريل يقدّم مهارة تصميم تخلي الـ AI يشتغل كـ Senior Product Designer: يسأل مين المستخدم وهدفه إيه، ويراجع الشاشات بصريًا.',
    'AI Agents', 'نظام الكاشير', 'ما نعتبرش أي شاشة منتهية قبل مراجعة بصرية.', '١) تشيك ليست من خمس خطوات',
    'متوسطة', 'جاهز', 'https://muse.ai/thread/aaa'],
  ['DRVO-MI-0002', 46379, 'https://www.facebook.com/reel/2/',
    'ريل عن حملة تسويق للمحتوى: إزاي تكتب كابشن وتختار صورة للبراند.',
    'Marketing', 'Elegant Home', 'المحتوى بيتكتب على أساس جمهور محدد.', '٢) اكتب ثلاث كابشنات',
    'عالية', 'تحليل', 'https://muse.ai/thread/bbb'],
  ['DRVO-MI-0003', 46380, 'https://www.facebook.com/reel/3/',
    'فكرة مساعد ذكي في شات واحد بيجمع كل الأدوات: تسأله بالعربي ويرد بأفكار تنفيذية.',
    'AI Agents', 'أدوات داخلية', 'الواجهة الواحدة أهم من عدد الأدوات.', '٣) ارسم الشاشة الأولى',
    'عالية', 'جاهز', ''],
];

const payload = (rows = GRID) => JSON.stringify({ generated_at: '2026-12-27T21:00:00Z', header: rows[0], rows: rows.slice(1) });

async function start(t, extra = {}) {
  const server = createControlPlane({
    deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctViewHash,
    now: () => Date.parse('2026-12-27T21:30:00Z'), ...extra,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

const asInstinct = { authorization: 'Basic ' + Buffer.from('instinct:' + instinctToken).toString('base64') };
const asWorkspace = { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') };

const push = (base, body, headers = asInstinct) => fetch(base + '/?ideas=push', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
});

const ideasPage = (base, search = '') => fetch(base + '/?section=ideas' + search).then((response) => response.text());
const keyed = (base, search = '') => ideasPage(base, (search ? '&' + search.replace(/^\?/, '') : '') + '&k=' + viewKey);

// ---------------------------------------------------------------- the sheet's shape

test('a raw sheet grid is read by its header, not by column position', () => {
  const parsed = parseIdeasState(payload());
  assert.equal(parsed.rows.length, 3);
  const [first] = parsed.rows;
  assert.equal(first.id, 'DRVO-MI-0001');
  assert.equal(first.category, 'AI Agents');
  assert.equal(first.priority, 'متوسطة');
  assert.equal(first.status, 'جاهز');
  // The serial number the sheet returns for a date is a date, not a number on the page.
  assert.equal(first.date, '2026-12-23');
  // The reel link is the first URL in the cell; the note that follows it is not a link.
  assert.equal(first.sourceUrl, 'https://www.facebook.com/reel/1/');
  // The analysis column carries the Muse conversation.
  assert.equal(first.museLink, 'https://muse.ai/thread/aaa');
  assert.equal(parsed.rows[2].date, '2026-12-24');
  assert.equal(parsed.rows[2].museLink, '');
});

test('a note where the analysis link should be is shown as a note, never as a link', () => {
  const body = JSON.stringify({
    generated_at: '2026-12-27T21:00:00Z',
    header: ['المعرّف', 'الملخص', 'رابط التحليل'],
    rows: [['X-3', 'فكرة', 'تعذر الوصول إلى الريل: صفحة Facebook بقيت فارغة']],
  });
  const [row] = parseIdeasState(body).rows;
  assert.equal(row.analysisUrl, '');
  assert.equal(row.museLink, '');
  assert.match(row.analysis, /تعذر الوصول/);
});

test('a column nobody knows is ignored, and a row without the keywords column still renders', () => {
  const body = JSON.stringify({
    generated_at: '2026-12-27T21:00:00Z',
    rows: [{ 'المعرّف': 'X-1', 'الملخص': 'فكرة عن البحث الذكي في الشيت', 'الفئة': 'AI Agents', 'عمود جديد': 'قيمة' }],
  });
  const parsed = parseIdeasState(body);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].id, 'X-1');
  assert.equal(parsed.rows[0].keywords, '');
  assert.equal(parsed.rows[0].title, 'فكرة عن البحث الذكي في الشيت');
});

test('the keywords column is read when it is there', () => {
  const body = JSON.stringify({
    generated_at: '2026-12-27T21:00:00Z',
    header: ['المعرّف', 'الملخص', 'كلمات مفتاحية'],
    rows: [['X-2', 'فكرة', 'شات, مساعد, chat, assistant']],
  });
  assert.equal(parseIdeasState(body).rows[0].keywords, 'شات, مساعد, chat, assistant');
});

test('a push that is not the documented shape is refused whole, never half-rendered', () => {
  assert.equal(parseIdeasState('not json'), null);
  assert.equal(parseIdeasState('{}'), null);
  assert.equal(parseIdeasState(JSON.stringify({ generated_at: '2026-12-27T21:00:00Z' })), null);
  assert.equal(parseIdeasState(JSON.stringify({ generated_at: 'yesterday', rows: [] })), null);
  assert.equal(parseIdeasState(JSON.stringify({ generated_at: '2026-12-27T21:00:00Z', rows: [[1, 2, 3]] })), null);
  assert.equal(parseIdeasState(JSON.stringify({ generated_at: '2026-12-27T21:00:00Z', rows: ['x'] })), null);
});

// ---------------------------------------------------------------- search

test('Arabic is folded before it is compared: hamza, teh marbuta, the article, digits', () => {
  assert.equal(normalizeArabic('أفكار'), 'افكار');
  assert.equal(normalizeArabic('فكرة'), 'فكره');
  assert.equal(normalizeArabic('الذكاء'), 'الذكا');
  assert.deepEqual(tokenize('أفكار تجمع الـ AI في شات واحد'), ['افكار', 'تجمع', 'ai', 'شات', 'واحد']);
  assert.deepEqual(tokenize('الذكاء الاصطناعي'), ['ذكا', 'اصطناعي']);
  assert.deepEqual(tokenize('٢٠٢٦'), ['2026']);
});

test('the example query finds the AI-chat row first and leaves the marketing row out', () => {
  const { rows } = parseIdeasState(payload());
  const found = searchRows(rows, 'أفكار تجمع الـ AI في شات واحد');
  assert.ok(found.length > 0);
  assert.equal(found[0].id, 'DRVO-MI-0003');
  assert.ok(!found.some((row) => row.id === 'DRVO-MI-0002'));
});

test('a row is found through its keywords even when the words are not in its text', () => {
  const rows = [{
    id: 'K-1', date: '2026-12-27', source: '', sourceUrl: '', title: 'حاجة عن الواجهات', summary: 'نص ملهوش علاقة',
    category: 'UI/UX', project: '', takeaway: '', tasks: '', priority: '', status: '', analysis: '', muse: '',
    museLink: '', keywords: 'chatbot, مساعد ذكي, محادثة',
  }, {
    id: 'K-2', date: '2026-12-27', source: '', sourceUrl: '', title: 'حاجة تانية', summary: 'نص ملهوش علاقة',
    category: 'Other', project: '', takeaway: '', tasks: '', priority: '', status: '', analysis: '', muse: '',
    museLink: '', keywords: '',
  }];
  const found = searchRows(rows, 'محادثة');
  assert.deepEqual(found.map((row) => row.id), ['K-1']);
});

test('a query with nothing searchable in it is not a search', () => {
  const { rows } = parseIdeasState(payload());
  assert.equal(searchRows(rows, '   '), null);
  assert.equal(searchRows(rows, 'في من على'), null);
});

// ---------------------------------------------------------------- state

test('the rows survive a restart through the store, and a bad push changes nothing', () => {
  let saved = null;
  const store = { read: () => saved, write: (value) => { saved = JSON.parse(JSON.stringify(value)); } };
  const state = createIdeasState({ now: () => 1000, store });
  assert.equal(state.read(), null);
  assert.equal(state.accept('{"generated_at":"2026-12-27T21:00:00Z","rows":[{"الملخص":"فكرة"}]}'), true);
  assert.equal(state.read().total, 1);
  assert.equal(state.read().writable, true);
  assert.equal(state.accept('{"nope":1}'), false);
  assert.equal(state.read().total, 1);
  const restarted = createIdeasState({ now: () => 2000, store });
  assert.equal(restarted.read().total, 1);
  assert.equal(restarted.read().generatedAt, Date.parse('2026-12-27T21:00:00Z'));
});

// ---------------------------------------------------------------- the route

test('the ideas push takes the same credential as the report, and only that one', async (t) => {
  const base = await start(t);
  assert.equal((await push(base, payload(), {})).status, 401);
  assert.equal((await push(base, payload(), asWorkspace)).status, 401);
  assert.equal((await push(base, payload(), { authorization: 'Basic ' + Buffer.from('instinct:' + 'x'.repeat(48)).toString('base64') })).status, 401);
  const accepted = await push(base, payload());
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { accepted: true, rows: 3, at: Date.parse('2026-12-27T21:30:00Z') });
});

test('a push that is not JSON is refused, and an oversized one is cut off', async (t) => {
  const base = await start(t);
  const wrongType = await fetch(base + '/?ideas=push', { method: 'POST', headers: { ...asInstinct, 'content-type': 'text/plain' }, body: 'x' });
  assert.equal(wrongType.status, 415);
  const huge = JSON.stringify({ generated_at: '2026-12-27T21:00:00Z', rows: [{ 'الملخص': 'x'.repeat(600 * 1024) }] });
  assert.equal((await push(base, huge)).status, 413);
});

test('the sender can check what the page is holding, with the same credential', async (t) => {
  const base = await start(t);
  assert.equal((await fetch(base + '/?ideas=state')).status, 401);
  assert.equal((await fetch(base + '/?ideas=state', { headers: asWorkspace })).status, 401);
  await push(base, payload());
  const held = await fetch(base + '/?ideas=state', { headers: asInstinct }).then((response) => response.json());
  assert.equal(held.rows, 3);
  assert.equal(held.generated_at, '2026-12-27T21:00:00.000Z');
  assert.equal(held.writable, false);
});

test('without the key the page carries no ideas at all', async (t) => {
  const base = await start(t);
  await push(base, payload());
  const html = await ideasPage(base);
  assert.match(html, /أفكار DRVO/);
  assert.match(html, /بتفتح باللينك اللي فيه المفتاح/);
  assert.doesNotMatch(html, /DRVO-MI-0001/);
  assert.doesNotMatch(html, /مساعد ذكي في شات واحد/);
  assert.doesNotMatch(html, /facebook\.com\/reel/);
  // A wrong key is not a key.
  const wrong = await ideasPage(base, '&k=wrong-key-wrong-key-wrong-key-wrong-key');
  assert.doesNotMatch(wrong, /DRVO-MI-0001/);
});

test('with the key the page renders the rows, the filters and the search', async (t) => {
  const base = await start(t);
  await push(base, payload());
  const html = await keyed(base);
  assert.match(html, /DRVO-MI-0001/);
  assert.match(html, /DRVO-MI-0003/);
  assert.match(html, /AI Agents/);
  assert.match(html, /محادثة ميوز/);
  assert.match(html, /https:\/\/muse\.ai\/thread\/aaa/);
  assert.match(html, /إجمالي <b>٣<\/b> فكرة/);
  // The key rides in the form and in every chip, so a filter never drops it.
  assert.match(html, /name="k" value="k{48}"/);
});

test('a category filter keeps only that category, and a search keeps only what matches', async (t) => {
  const base = await start(t);
  await push(base, payload());
  const filtered = await keyed(base, 'cat=Marketing');
  assert.match(filtered, /DRVO-MI-0002/);
  assert.doesNotMatch(filtered, /DRVO-MI-0001/);
  const searched = await keyed(base, 'q=' + encodeURIComponent('شات واحد'));
  assert.match(searched, /DRVO-MI-0003/);
  assert.doesNotMatch(searched, /DRVO-MI-0002/);
  assert.match(searched, /لقيت <b>١<\/b> فكرة/);
});

test('an empty page says so instead of showing zeros', async (t) => {
  const base = await start(t);
  const html = await keyed(base);
  assert.match(html, /لسه مفيش داتا وصلت من الشيت/);
  assert.doesNotMatch(html, /إجمالي <b>٠<\/b>/);
});

test('the ideas page does not disturb the monitor page or the device API', async (t) => {
  const base = await start(t);
  await push(base, payload());
  const instinctPage = await fetch(base + '/?section=instinct', { headers: asWorkspace }).then((response) => response.text());
  assert.match(instinctPage, /شغل انستكنت/);
  assert.equal((await fetch(base + '/v1/device')).status, 401);
  const overview = await fetch(base + '/?section=overview').then((response) => response.text());
  assert.match(overview, /أفكار DRVO/);
});
