import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

test('the pushed report is what the page shows, with its own time', async (t) => {
  const base = await start(t);
  await push(base, report);
  const html = await page(base);
  assert.match(html, /شغل انستكنت/);
  assert.match(html, /بناء صفحة متابعة انستكنت/);
  assert.match(html, /محتاج قرارك/);
  assert.match(html, /بقى فيه واجهة قدامية/);
  // 14:40 server time against a 14:36 report: fresh, and the time is shown in Cairo time.
  assert.match(html, /محدّث/);
  assert.match(html, /آخر تقرير/);
  assert.doesNotMatch(html, /البيانات قديمة/);
  // The overview leads with the same block, so the signed-in landing page answers his question.
  const overview = await page(base, '/?section=overview');
  assert.match(overview, /شغل انستكنت/);
  assert.match(overview, /محفظة DRVO/);
});

test('an old report is labelled old instead of being presented as current', async (t) => {
  let now = Date.parse('2026-12-24T14:40:00Z');
  const base = await start(t, () => now);
  await push(base, report);
  now += 3 * 60 * 60 * 1000;
  const html = await page(base);
  assert.match(html, /البيانات قديمة/);
  assert.match(html, /قبل ٣ ساعات/);
  assert.match(html, /أي شغل حصل بعد كده مش ظاهر هنا/);
});

test('a report cannot inject markup into the page', async (t) => {
  const base = await start(t);
  await push(base, {
    generated_at: '2026-12-24T14:36:00Z',
    running: [{ title: '<script>alert(1)</script>', line: '" onmouseover="alert(2)' }],
    waiting: [], done: [],
  });
  const html = await page(base);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /onmouseover="alert\(2\)"/);
});

test('malformed and oversized reports are refused and leave the last good one in place', async (t) => {
  const base = await start(t);
  await push(base, report);
  assert.equal((await push(base, { running: [] })).status, 400);
  assert.equal((await push(base, 'not json')).status, 400);
  assert.equal((await push(base, { generated_at: 'yesterday', running: [] })).status, 400);
  assert.equal((await push(base, { generated_at: '2026-12-24T14:36:00Z', running: 'nope' })).status, 400);
  const huge = { generated_at: '2026-12-24T14:36:00Z', running: [{ title: 'x'.repeat(70000) }] };
  assert.equal((await push(base, huge)).status, 413);
  const html = await page(base);
  assert.match(html, /بناء صفحة متابعة انستكنت/);
});

test('with no report at all the page says so instead of showing zeros', async (t) => {
  const base = await start(t);
  const html = await page(base);
  assert.match(html, /مافيش بيانات/);
  assert.match(html, /مافيش تقرير يعني مافيش أرقام/);
  assert.doesNotMatch(html, /خلص النهاردة<\/span><\/div>/);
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
  assert.equal((html.match(/صفحة شغل انستكنت/g) ?? []).length, 1);
  assert.match(html, /الإجمالي <b>٢<\/b> · شغال <b>١<\/b> · مستني ردك <b>١<\/b> · خلص <b>٠<\/b>/);
});

test('a single tasks array carries the state, and every task lands in exactly one place', async (t) => {
  const base = await start(t);
  const report = {
    generated_at: '2026-12-24T14:36:00Z',
    tasks: [
      { id: 'a', title: 'شغال واحد', line: '', at: '2026-12-24T14:30:00Z', status: 'working' },
      { id: 'b', title: 'مستني واحد', line: 'قرارك', at: '2026-12-24T14:00:00Z', status: 'waiting' },
      { id: 'c', title: 'مستني دوره', line: '', at: '2026-12-22T14:00:00Z', status: 'queued' },
      { id: 'd', title: 'خلص واحد', line: '', at: '2026-12-24T13:00:00Z', status: 'done' },
      { id: 'd', title: 'خلص واحد', line: 'نفس الحاجة', at: '2026-12-24T13:00:00Z', status: 'done' },
    ],
  };
  assert.equal((await push(base, report)).status, 200);
  const html = await page(base);
  assert.match(html, /الإجمالي <b>٤<\/b>/);
  assert.match(html, /شغال <b>١<\/b>/);
  assert.match(html, /مستني ردك <b>١<\/b>/);
  assert.match(html, /مستني دوره <b>١<\/b>/);
  assert.match(html, /خلص <b>١<\/b>/);
  assert.equal((html.match(/خلص واحد/g) ?? []).length, 1);
  // The page reloads itself so a fresh report shows up without him touching it.
  assert.match(html, /http-equiv="refresh" content="60"/);
  // No broken loader ring left on the cards.
  assert.doesNotMatch(html, /class="ring/);
});

test('every card says when its own state changed, and a waiting card points at its chat', async (t) => {
  const base = await start(t);
  await push(base, {
    generated_at: '2026-12-24T14:36:00Z',
    tasks: [
      { id: 'a', title: 'خطة المحتوى', line: 'مستني انت تملي الخطة', status: 'waiting', at: '2026-12-24T14:30:00Z', chat: 'telegram' },
      { id: 'b', title: 'فيديو البيبي', line: 'محتاج قرار التنفيذ', status: 'waiting', at: '2026-12-24T14:20:00Z', chat: 'app' },
      { id: 'c', title: 'من غير وقت', line: 'مفيش وقت في التقرير', status: 'working' },
    ],
  });
  const html = await page(base);
  // 14:40 against a card last changed at 14:30.
  assert.match(html, /آخر تغيير قبل ١٠ دقايق/);
  assert.match(html, /آخر تغيير قبل ٢٠ دقيقة/);
  assert.match(html, /href="https:\/\/t\.me\/instinct_telegram_bot"/);
  assert.match(html, /التليجرام/);
  assert.match(html, /الشات/);
  // A card the report gave no time for says so rather than borrowing the report's time.
  assert.match(html, /من غير وقت/);
  // Every card can be closed from the page.
  assert.equal((html.match(/خلصت/g) || []).length, 3);
});

test('he can close a card; the card leaves at once and the action waits for the real todo', async (t) => {
  const base = await start(t);
  const tasks = [
    { id: 'a', title: 'خطة المحتوى', line: 'مستني انت', status: 'waiting', at: '2026-12-24T14:30:00Z' },
    { id: 'b', title: 'فيديو البيبي', line: 'قرار التنفيذ', status: 'working', at: '2026-12-24T14:20:00Z' },
  ];
  await push(base, { generated_at: '2026-12-24T14:36:00Z', tasks });
  assert.match(await page(base), /فيديو البيبي/);

  const closed = await fetch(base + '/v1/instinct/closed', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: 'b', title: 'فيديو البيبي' }).toString(),
    redirect: 'manual',
  });
  assert.equal(closed.status, 303);
  assert.equal(closed.headers.get('location'), '/?section=instinct');

  const after = await page(base);
  assert.doesNotMatch(after, /فيديو البيبي/);
  // The numbers come from what is left, so they still add up.
  assert.match(after, /الإجمالي <b>١<\/b>/);
  assert.match(after, /شغال <b>٠<\/b>/);

  // The queue is for the credential that owns the report, not for the open page.
  assert.equal((await fetch(base + '/v1/instinct/actions')).status, 401);
  const queue = await fetch(base + '/v1/instinct/actions', {
    headers: { authorization: 'Basic ' + Buffer.from('instinct:' + instinctToken).toString('base64') },
  });
  assert.equal(queue.status, 200);
  const queued = await queue.json();
  assert.equal(queued.actions.length, 1);
  assert.equal(queued.actions[0].id, 'b');
  assert.equal(queued.actions[0].title, 'فيديو البيبي');

  // A report that still names it keeps it closed: his close wins until the report drops it.
  await push(base, { generated_at: '2026-12-24T14:38:00Z', tasks });
  assert.doesNotMatch(await page(base), /فيديو البيبي/);

  // Once the report drops it, the dismissal is forgotten, so the id can be reported again.
  await push(base, { generated_at: '2026-12-24T14:39:00Z', tasks: [tasks[0]] });
  await push(base, { generated_at: '2026-12-24T14:40:00Z', tasks });
  assert.match(await page(base), /فيديو البيبي/);
});

test('a close survives a restart because the closed set is written to disk', async (t) => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'drvo-instinct-'));
  const statePath = join(dir, 'closed.json');
  const now = () => Date.parse('2026-12-24T14:40:00Z');

  const boot = async () => {
    const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, instinctTokenHash, instinctStatePath: statePath, now });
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
  const closed = await fetch(first.base + '/?instinct=closed', {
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
