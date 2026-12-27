import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createControlPlane } from '../../central/server.mjs';

const deviceToken = 'd'.repeat(64);
const viewToken = 'v'.repeat(64);
const instinctToken = 'i'.repeat(48);
const instinctTokenHash = createHash('sha256').update(instinctToken).digest('hex');

async function start(t, now = () => Date.parse('2026-12-24T14:40:00Z')) {
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, now });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

const page = (base, path = '/?section=instinct') => fetch(base + path, {
  headers: { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') },
}).then((response) => response.text());

const push = (base, body, token = instinctToken) => fetch(base + '/', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Basic ' + Buffer.from('instinct:' + token).toString('base64') } : {}) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const report = {
  generated_at: '2026-12-24T14:36:00Z',
  running: [{ title: 'بناء صفحة متابعة انستكنت', line: 'شغال على الواجهة والاختبارات', at: '2026-12-24T14:30:00Z' }],
  waiting: [{ title: 'وحدات Flow', line: 'محتاج قرارك: تزوّد وحدات ولا نكمل بالمتاح', at: '2026-12-24T14:20:00Z' }],
  done: [{ title: 'موقع agents.drvotech.com', line: 'بقى فيه واجهة قدامية', at: '2026-12-24T14:05:00Z' }],
};

test('an Instinct report needs the Instinct credential, not the workspace one', async (t) => {
  const base = await start(t);
  assert.equal((await push(base, report, null)).status, 401);
  assert.equal((await push(base, report, 'x'.repeat(48))).status, 401);
  const workspaceCredential = 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64');
  const asOperator = await fetch(base + '/', { method: 'POST', headers: { 'content-type': 'application/json', authorization: workspaceCredential }, body: JSON.stringify(report) });
  assert.equal(asOperator.status, 401);
  const accepted = await push(base, report);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).accepted, true);
});


test('the public page shows the numbers and the report time, and no task text at all', async (t) => {
  const base = await start(t);
  await push(base, report);
  const html = await page(base);
  assert.match(html, /شغل انستكنت/);
  assert.match(html, /محدّث/);
  assert.match(html, /آخر تقرير/);
  assert.match(html, /الإجمالي <b>٣<\/b>/);
  // The page is open to anyone with the link, so the work itself never appears on it.
  assert.doesNotMatch(html, /بناء صفحة متابعة انستكنت/);
  assert.doesNotMatch(html, /محتاج قرارك/);
  assert.doesNotMatch(html, /بقى فيه واجهة قدامية/);
  assert.doesNotMatch(html, /<article class="row/);
});

test('an old report is labelled old instead of being presented as current', async (t) => {
  const base = await start(t);
  await push(base, report);
  const late = Date.parse('2026-12-24T17:00:00Z');
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, now: () => late });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const older = 'http://127.0.0.1:' + server.address().port;
  await push(older, report);
  const html = await page(older);
  assert.match(html, /البيانات قديمة/);
  assert.match(html, /أي شغل حصل بعد كده مش ظاهر هنا/);
});

test('a report cannot inject markup into the page', async (t) => {
  const base = await start(t);
  const hostile = {
    generated_at: '2026-12-24T14:36:00Z',
    tasks: [{ id: 'x', title: '<script>alert(1)</script>', line: '"><img src=x onerror=alert(1)>', status: 'working', at: '2026-12-24T14:30:00Z' }],
  };
  await push(base, hostile);
  const html = await page(base);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /onerror=/);
  // Nothing of the report's text reaches the page, hostile or not.
  assert.doesNotMatch(html, /onerror=alert/);
  assert.doesNotMatch(html, /<img src=x/);
});

test('malformed and oversized reports are refused and leave the last good one in place', async (t) => {
  const base = await start(t);
  await push(base, report);
  assert.equal((await push(base, 'not json')).status, 400);
  assert.equal((await push(base, { tasks: 'nope' })).status, 400);
  const huge = { generated_at: '2026-12-24T14:36:00Z', tasks: Array.from({ length: 500 }, (_, index) => ({ id: 'i' + index, title: 'x'.repeat(200), status: 'working' })) };
  assert.equal((await push(base, huge)).status, 413);
  const html = await page(base);
  assert.match(html, /الإجمالي <b>٣<\/b>/);
});

test('with no report at all the page says so instead of showing zeros', async (t) => {
  const base = await start(t);
  const html = await page(base);
  assert.match(html, /مافيش تقرير يعني مافيش أرقام/);
  assert.doesNotMatch(html, /الإجمالي/);
});

test('one task, one state: the same work in two sections collapses, and the counts add up', async (t) => {
  const base = await start(t);
  const duplicated = {
    generated_at: '2026-12-24T14:36:00Z',
    running: [{ title: 'صفحة شغل انستكنت', line: 'بظبط الأرقام', at: '2026-12-24T14:30:00Z' }],
    waiting: [{ title: 'خطة المحتوى', line: 'مستني انت', at: '2026-12-24T13:00:00Z' }],
    done: [{ title: 'صفحة شغل انستكنت', line: 'اتعملت من جديد', at: '2026-12-24T14:00:00Z' }],
  };
  assert.equal((await push(base, duplicated)).status, 200);
  const html = await page(base);
  assert.match(html, /الإجمالي <b>٢<\/b> · شغال <b>١<\/b> · مستني ردك <b>١<\/b> · خلص <b>٠<\/b>/);
  assert.doesNotMatch(html, /صفحة شغل انستكنت/);
});

test('a single tasks array carries the state, and every task lands in exactly one place', async (t) => {
  const base = await start(t);
  const single = {
    generated_at: '2026-12-24T14:36:00Z',
    tasks: [
      { id: 'a', title: 'شغال واحد', line: '', at: '2026-12-24T14:30:00Z', status: 'working' },
      { id: 'b', title: 'مستني واحد', line: 'قرارك', at: '2026-12-24T14:00:00Z', status: 'waiting' },
      { id: 'c', title: 'مستني دوره', line: '', at: '2026-12-22T14:00:00Z', status: 'queued' },
      { id: 'd', title: 'خلص واحد', line: '', at: '2026-12-24T13:00:00Z', status: 'done' },
      { id: 'd', title: 'خلص واحد', line: 'نفس الحاجة', at: '2026-12-24T13:00:00Z', status: 'done' },
    ],
  };
  assert.equal((await push(base, single)).status, 200);
  const html = await page(base);
  assert.match(html, /الإجمالي <b>٤<\/b>/);
  assert.match(html, /شغال <b>١<\/b>/);
  assert.match(html, /مستني ردك <b>١<\/b>/);
  assert.match(html, /مستني دوره <b>١<\/b>/);
  assert.match(html, /خلص <b>١<\/b>/);
  assert.match(html, /http-equiv="refresh" content="60"/);
  assert.doesNotMatch(html, /class="ring/);
  // No task text on the public page, and no close form either.
  assert.doesNotMatch(html, /خلص واحد/);
  assert.doesNotMatch(html, /instinct=closed/);
});

test('closing a card still works through the endpoint and the count drops by one', async (t) => {
  const base = await startWithView(t);
  const tasks = [
    { id: 'a', title: 'خطة المحتوى', line: 'مستني انت', status: 'waiting', at: '2026-12-24T14:30:00Z' },
    { id: 'b', title: 'فيديو البيبي', line: 'قرار التنفيذ', status: 'working', at: '2026-12-24T14:20:00Z' },
  ];
  await push(base, { generated_at: '2026-12-24T14:36:00Z', tasks });
  assert.match(await page(base), /الإجمالي <b>٢<\/b>/);
  // A write from the page needs the view key or the view cookie.
  const anonymous = await fetch(base + '/?instinct=closed', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'b' }).toString(),
    redirect: 'manual',
  });
  assert.equal(anonymous.status, 401);
  assert.match(await page(base), /الإجمالي <b>٢<\/b>/);
  const closed = await fetch(base + '/?instinct=closed&k=' + viewKey, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'b' }).toString(),
    redirect: 'manual',
  });
  assert.equal(closed.status, 303);
  const after = await page(base);
  assert.match(after, /الإجمالي <b>١<\/b>/);
  assert.match(after, /شغال <b>٠<\/b>/);
  // The queue is for the credential that owns the report, not for the open page.
  assert.equal((await fetch(base + '/?instinct=actions')).status, 401);
  const queue = await fetch(base + '/?instinct=actions', {
    headers: { authorization: 'Basic ' + Buffer.from('instinct:' + instinctToken).toString('base64') },
  });
  assert.equal(queue.status, 200);
  const body = await queue.json();
  assert.equal(body.actions.length, 1);
  assert.equal(body.actions[0].id, 'b');
});

test('a close survives a restart because the closed set is written to disk', async (t) => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'drvo-instinct-'));
  const statePath = join(dir, 'closed.json');
  const now = () => Date.parse('2026-12-24T14:40:00Z');

  const boot = async () => {
    const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctViewHash: viewHash, instinctStatePath: statePath, now });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
  };

  const tasks = [
    { id: 'a', title: 'خطة المحتوى', line: 'مستني انت', status: 'waiting', at: '2026-12-24T14:30:00Z' },
    { id: 'b', title: 'فيديو البيبي', line: 'قرار', status: 'working', at: '2026-12-24T14:20:00Z' },
  ];
  const first = await boot();
  t.after(first.close);
  await push(first.base, { generated_at: '2026-12-24T14:36:00Z', tasks });
  const closed = await fetch(first.base + '/?instinct=closed&k=' + viewKey, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'b' }).toString(),
    redirect: 'manual',
  });
  assert.equal(closed.status, 303);
  assert.doesNotMatch(await page(first.base), /فيديو البيبي/);
  assert.match(readFileSync(statePath, 'utf8'), /فيديو البيبي/);
  await first.close();

  // A new process, the same file: the card he closed is still closed.
  const second = await boot();
  t.after(second.close);
  await push(second.base, { generated_at: '2026-12-24T14:38:00Z', tasks });
  assert.doesNotMatch(await page(second.base), /فيديو البيبي/);
  const queue = await fetch(second.base + '/?instinct=actions', {
    headers: { authorization: 'Basic ' + Buffer.from('instinct:' + instinctToken).toString('base64') },
  });
  assert.equal(queue.status, 200);
  assert.equal((await queue.json()).actions.length, 1);
  // The queue read is behind the Instinct credential, not the open page.
  assert.equal((await fetch(second.base + '/?instinct=actions')).status, 401);
});

test('a store that cannot write says so instead of pretending the close was saved', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'drvo-instinct-'));
  // A path inside a regular file can never be a directory, so every write fails.
  const blocked = join(dir, 'blocked');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(blocked, 'not a directory');
  const statePath = join(blocked, 'closed.json');
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctViewHash: viewHash, instinctStatePath: statePath, now: () => Date.parse('2026-12-24T14:40:00Z') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  await push(base, { generated_at: '2026-12-24T14:36:00Z', tasks: [{ id: 'a', title: 'خطة المحتوى', line: '', status: 'waiting', at: '2026-12-24T14:30:00Z' }] });
  const closed = await fetch(base + '/?instinct=closed&k=' + viewKey, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'a' }).toString(),
    redirect: 'manual',
  });
  assert.equal(closed.status, 303);
  // The card still leaves the list for him, but the queue reports the failure.
  assert.doesNotMatch(await page(base), /خطة المحتوى/);
  const queue = await fetch(base + '/?instinct=actions', {
    headers: { authorization: 'Basic ' + Buffer.from('instinct:' + instinctToken).toString('base64') },
  });
  const body = await queue.json();
  assert.equal(body.actions.length, 1);
  assert.equal(body.state.writable, false);
  assert.ok(body.state.error, 'the failure is named');
});

// The detail view: task titles, the lines, and the two sentences he copies back to the chat.
// It renders only for the private view key; the open page keeps its counts and nothing else.
const viewKey = 'k3y-'.repeat(9);
const viewHash = createHash('sha256').update(viewKey).digest('hex');

async function startWithView(t) {
  const server = createControlPlane({
    deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctViewHash: viewHash,
    now: () => Date.parse('2026-12-24T14:40:00Z'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('the private view key renders the tasks, and the open page never does', async (t) => {
  const base = await startWithView(t);
  assert.equal((await push(base, report)).status, 200);

  const open = await fetch(base + '/?section=instinct').then((response) => response.text());
  assert.doesNotMatch(open, /<article class="row/);
  assert.doesNotMatch(open, /بناء صفحة متابعة انستكنت/);
  assert.doesNotMatch(open, /data-copy=/);
  assert.doesNotMatch(open, /<script/);

  const detail = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(detail, /<article class="row/);
  assert.match(detail, /بناء صفحة متابعة انستكنت/);
  assert.match(detail, /محتاج قرارك: تزوّد وحدات ولا نكمل بالمتاح/);
  assert.match(detail, /data-copy=/);
  assert.match(detail, /<script>/);
  // The sentence he takes back to the chat closes one named task and carries its id.
  assert.match(detail, /اقفل تاسك «بناء صفحة متابعة انستكنت» — خلصت منه\./);
  assert.match(detail, /إيه آخر حاجة في تاسك «وحدات Flow»\؟/);
  // Done work keeps its number and loses its name, even on the private view.
  assert.match(detail, /<h2>خلص<span>١<\/span><\/h2>/);
  assert.doesNotMatch(detail, /<h3>موقع agents\.drvotech\.com<\/h3>/);
});

test('a wrong or missing view key falls back to the public page', async (t) => {
  const base = await startWithView(t);
  await push(base, report);
  for (const path of ['/?section=instinct&k=' + 'x'.repeat(36), '/?section=instinct&k=', '/?section=instinct']) {
    const body = await fetch(base + path).then((response) => response.text());
    assert.doesNotMatch(body, /<article class="row/, path);
    assert.doesNotMatch(body, /data-copy=/, path);
  }
  // The header does not hand the public page the script the private view uses.
  const response = await fetch(base + '/?section=instinct');
  assert.doesNotMatch(response.headers.get('content-security-policy') ?? '', /script-src/);
  const privateResponse = await fetch(base + '/?section=instinct&k=' + viewKey);
  assert.match(privateResponse.headers.get('content-security-policy') ?? '', /script-src 'unsafe-inline'/);
});

test('the refresh link on the private view keeps the key instead of dropping to the public page', async (t) => {
  const base = await startWithView(t);
  await push(base, report);
  const detail = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(detail, /<div class="foot"><a href="">تحديث<\/a>/);
  const open = await fetch(base + '/?section=instinct').then((response) => response.text());
  assert.match(open, /<div class="foot"><a href="\/\?section=instinct">تحديث<\/a>/);
});

// Opening the keyed link once leaves a cookie, so the phone keeps the detail view on a plain
// visit. The cookie carries a value derived from the key, never the key itself.
const viewCookieHash = createHash('sha256').update(createHmac('sha256', viewKey).update('instinct-view-cookie-v1').digest('hex')).digest('hex');

async function startWithCookie(t) {
  const server = createControlPlane({
    deviceId: 'windows', deviceToken, viewToken, instinctTokenHash,
    instinctViewHash: viewHash, instinctViewCookieHash: viewCookieHash,
    now: () => Date.parse('2026-12-24T14:40:00Z'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('the keyed link sets a long-lived cookie that keeps the detail view', async (t) => {
  const base = await startWithCookie(t);
  await push(base, report);

  const keyed = await fetch(base + '/?section=instinct&k=' + viewKey);
  const cookie = (keyed.headers.getSetCookie?.() ?? [keyed.headers.get('set-cookie')]).join(';');
  assert.match(cookie, /instinct_view=[a-f0-9]{64}/);
  assert.match(cookie, /Max-Age=31536000/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.doesNotMatch(cookie, new RegExp(viewKey));
  assert.match(await keyed.text(), /<article class="row/);

  const value = /instinct_view=([a-f0-9]{64})/.exec(cookie)[1];
  const plain = await fetch(base + '/?section=instinct', { headers: { cookie: 'instinct_view=' + value } });
  const body = await plain.text();
  assert.match(body, /<article class="row/);
  assert.match(body, /data-copy=/);
  assert.match(plain.headers.get('content-security-policy') ?? '', /script-src 'unsafe-inline'/);
  assert.equal(plain.headers.get('set-cookie'), null);

  // A plain visit with no cookie at all is still the counts-only page.
  const anonymous = await fetch(base + '/?section=instinct').then((response) => response.text());
  assert.doesNotMatch(anonymous, /<article class="row/);
  assert.doesNotMatch(anonymous, /data-copy=/);

  // A wrong or stale cookie is refused.
  const forged = await fetch(base + '/?section=instinct', { headers: { cookie: 'instinct_view=' + 'a'.repeat(64) } })
    .then((response) => response.text());
  assert.doesNotMatch(forged, /<article class="row/);
  assert.doesNotMatch(forged, /data-copy=/);
});

// The page's job is to say whether work is running. A report that carries the number of agents
// working right now shows it even when no open todo belongs to an agent.
test('the running-agents figure is shown independently of the todo list', async (t) => {
  const base = await startWithView(t);
  await push(base, { generated_at: '2026-12-24T14:36:00Z', running_agents: 3, running_window_minutes: 10, tasks: [
    { id: 'a', title: 'حاجة مستنية ردك', line: '', at: '2026-12-24T14:20:00Z', status: 'waiting' },
  ] });
  const body = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(body, /وكلاء شغالين دلوقتي/);
  assert.match(body, /· وكلاء شغالين <b>٣<\/b>/);
  // The task tally still adds up on its own.
  assert.match(body, /الإجمالي <b>١<\/b>/);
});

test('a report without the figure falls back to the tasks it knows are in progress', async (t) => {
  const base = await startWithView(t);
  await push(base, { generated_at: '2026-12-24T14:36:00Z', tasks: [
    { id: 'a', title: 'شغال عليه', line: '', at: '2026-12-24T14:20:00Z', status: 'working' },
  ] });
  const body = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(body, /شغال عليه<\/span><\/div>/);
  assert.doesNotMatch(body, /وكلاء شغالين/);
});

// The recommendations and the ask box: Instinct writes the recommendations from the same state the
// report carries, and he writes the questions. Both belong to the private view only, because both
// name real work and the open page is readable by anyone with the link.
async function startWithClock(t, { statePath = null } = {}) {
  let clock = Date.parse('2026-12-24T14:40:00Z');
  const server = createControlPlane({
    deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctViewHash: viewHash,
    instinctStatePath: statePath, now: () => clock,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: 'http://127.0.0.1:' + server.address().port, tick: (ms) => { clock += ms; } };
}

const ask = (base, body, { path = '/?instinct=ask', cookie = null, origin = 'https://agents.drvotech.com' } = {}) => fetch(base + path, {
  method: 'POST',
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    ...(origin ? { origin } : {}),
    ...(cookie ? { cookie } : {}),
  },
  body: new URLSearchParams(body).toString(),
  redirect: 'manual',
});

const questionsQueue = (base, token = instinctToken) => fetch(base + '/?instinct=questions', {
  headers: token ? { authorization: 'Basic ' + Buffer.from('instinct:' + token).toString('base64') } : {},
});

const withRecs = {
  generated_at: '2026-12-24T14:36:00Z',
  recommendations: [
    { id: 'r1', text: 'قرر في طلب الكاشير', why: 'واقف عليه من امبارح', todo: 'todo-a', at: '2026-12-24T14:30:00Z' },
    { id: 'r2', text: 'بص على فيديو البوفيه', why: 'مستني رأيك', at: '2026-12-24T14:20:00Z' },
  ],
  tasks: [{ id: 'a', title: 'طلب الكاشير', line: 'مستني قرارك', at: '2026-12-24T14:20:00Z', status: 'waiting' }],
};

test('the recommendations ride in on the report and only the private view renders them', async (t) => {
  const base = await startWithView(t);
  assert.equal((await push(base, withRecs)).status, 200);

  const open = await fetch(base + '/?section=instinct').then((response) => response.text());
  assert.doesNotMatch(open, /<h2>اللي بعده/);
  assert.doesNotMatch(open, /قرر في طلب الكاشير/);
  assert.doesNotMatch(open, /اسأل انستكنت/);
  assert.doesNotMatch(open, /<form/);

  const detail = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(detail, /<h2>اللي بعده/);
  assert.match(detail, /قرر في طلب الكاشير/);
  assert.match(detail, /واقف عليه من امبارح/);
  assert.match(detail, /اسأل انستكنت/);
  assert.match(detail, /action="\/\?instinct=ask"/);
});

test('a report with no recommendations renders none, and more than five are cut to five', async (t) => {
  const base = await startWithView(t);
  await push(base, { generated_at: '2026-12-24T14:36:00Z', tasks: [] });
  const plain = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.doesNotMatch(plain, /<h2>اللي بعده/);

  const many = Array.from({ length: 9 }, (unused, index) => ({ id: 'r' + index, text: 'ترشيح رقم ' + (index + 1) }));
  await push(base, { generated_at: '2026-12-24T14:37:00Z', recommendations: many, tasks: [] });
  const body = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(body, /ترشيح رقم 5/);
  assert.doesNotMatch(body, /ترشيح رقم 6/);
});

test('a question needs the view key or the view cookie, and the queue needs the Instinct credential', async (t) => {
  const { base } = await startWithClock(t);
  await push(base, withRecs);
  // The open page is readable by anyone with the link, so it must not be able to post.
  assert.equal((await ask(base, { q: 'أركز على إيه؟' })).status, 401);
  assert.equal((await questionsQueue(base, null)).status, 401);
  // A foreign origin is refused even with the key.
  assert.equal((await ask(base, { q: 'سؤال', k: viewKey }, { origin: 'https://evil.example' })).status, 403);
  // The key in the body works, and it comes back in the redirect so the detail view survives.
  const keyed = await ask(base, { q: 'أركز على إيه الأسبوع ده؟', k: viewKey });
  assert.equal(keyed.status, 303);
  assert.match(keyed.headers.get('location'), /^\/\?section=instinct&k=/);
  assert.match(keyed.headers.get('location'), /asked=1$/);
});

test('a question is stored, answered by the next report, and the answer shows on the page', async (t) => {
  const { base } = await startWithClock(t);
  await push(base, withRecs);
  await ask(base, { q: 'أركز على إيه الأسبوع ده؟', k: viewKey });

  const queue = await questionsQueue(base);
  assert.equal(queue.status, 200);
  const pending = (await queue.json()).questions;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].text, 'أركز على إيه الأسبوع ده؟');
  const id = pending[0].id;

  const before = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(before, /أركز على إيه الأسبوع ده؟/);
  assert.match(before, /مستني الرد\./);

  // The answer rides in on the report, keyed by the question.
  await push(base, { ...withRecs, generated_at: '2026-12-24T14:42:00Z', answers: [{ id, text: 'ابدأ بقرار الكاشير، وبعده فيديو البوفيه.', at: '2026-12-24T14:41:00Z' }] });
  assert.equal((await (await questionsQueue(base)).json()).questions.length, 0);
  const after = await fetch(base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(after, /ابدأ بقرار الكاشير، وبعدة فيديو البوفيه\.|ابدأ بقرار الكاشير، وبعده فيديو البوفيه\./);
  assert.doesNotMatch(after, /مستني الرد\./);
});

test('the question box refuses an empty question and a double tap', async (t) => {
  const { base, tick } = await startWithClock(t);
  await push(base, withRecs);
  const empty = await ask(base, { q: '   ', k: viewKey });
  assert.match(empty.headers.get('location'), /asked=empty$/);
  const first = await ask(base, { q: 'سؤال أول', k: viewKey });
  assert.match(first.headers.get('location'), /asked=1$/);
  const second = await ask(base, { q: 'سؤال تاني', k: viewKey });
  assert.match(second.headers.get('location'), /asked=slow$/);
  assert.equal((await (await questionsQueue(base)).json()).questions.length, 1);
  tick(31 * 1000);
  const third = await ask(base, { q: 'سؤال تالت', k: viewKey });
  assert.match(third.headers.get('location'), /asked=1$/);
  assert.equal((await (await questionsQueue(base)).json()).questions.length, 2);
});

test('a question and its answer survive a restart because they are written to the store', async (t) => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'drvo-instinct-'));
  const statePath = join(dir, 'closed.json');

  const first = await startWithClock(t, { statePath });
  await push(first.base, withRecs);
  await ask(first.base, { q: 'أركز على إيه الأسبوع ده؟', k: viewKey });
  const id = (await (await questionsQueue(first.base)).json()).questions[0].id;

  const second = await startWithClock(t, { statePath });
  const pending = (await (await questionsQueue(second.base)).json()).questions;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, id);
  await push(second.base, { ...withRecs, answers: [{ id, text: 'قرار الكاشير الأول.' }] });
  const third = await startWithClock(t, { statePath });
  assert.equal((await (await questionsQueue(third.base)).json()).questions.length, 0);
  // A fresh process with a report that no longer carries the answer: the stored pair still renders.
  await push(third.base, { generated_at: '2026-12-24T14:45:00Z', tasks: [] });
  const page = await fetch(third.base + '/?section=instinct&k=' + viewKey).then((response) => response.text());
  assert.match(page, /قرار الكاشير الأول\./);
});
