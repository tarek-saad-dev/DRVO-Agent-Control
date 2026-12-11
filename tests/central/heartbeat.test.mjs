import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlane } from '../../central/server.mjs';
import { sendHeartbeat } from '../../backend/bridge/heartbeat.mjs';

test('health-only Windows heartbeat is authenticated, scoped and expires', async (t) => {
  let now = 1000;
  const deviceToken = 'd'.repeat(64);
  const viewToken = 'v'.repeat(64);
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, now: () => now });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (endpoint, token, init = {}) => fetch(base + endpoint, {
    ...init, headers: { ...init.headers, authorization: 'Bearer ' + token },
  });
  const view = () => request('/v1/device', viewToken).then((r) => r.json());
  assert.equal((await view()).online, false);
  const guest = await fetch(base + '/');
  assert.equal(guest.status, 401);
  assert.match(guest.headers.get('www-authenticate'), /Basic realm="DRVO Workspace"/);
  const openWorkspace = () => fetch(base + '/', {
    headers: { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') },
  }).then((r) => r.text());
  assert.match(await openWorkspace(), /الجهاز غير متصل/);
  assert.equal((await request('/v1/device', deviceToken)).status, 401);
  const heartbeat = { protocol: 1, backend: '0.3.3', schema: 6, database: 'ready' };
  const post = (token, data) => request('/v1/heartbeat', token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  assert.equal((await post(viewToken, heartbeat)).status, 401);
  assert.equal((await post(deviceToken, { ...heartbeat, conversation: 'private' })).status, 400);
  assert.equal((await request('/v1/execute', deviceToken, { method: 'POST' })).status, 404);
  await sendHeartbeat({ controlUrl: 'https://central.example', token: deviceToken, overviewToken: 'test-local-only', fetchImpl: async (url, init) => {
    if (url === 'http://127.0.0.1:47321/health') {
      return Response.json({ ok: true, version: '0.3.3', schemaVersion: 6, database: 'local-name' });
    }
    if (url === 'http://127.0.0.1:47321/overview') {
      assert.equal(init.headers['X-DRVO-Token'], 'test-local-only');
      return Response.json({ counts: { projects: 3, agents: 4, tasks: 5, messages: 400 }, projects: [{ name: 'private-name' }] });
    }
    assert.equal(url, 'https://central.example/v1/heartbeat');
    assert.equal(Object.hasOwn(init.headers, 'X-DRVO-Token'), false);
    return fetch(base + '/v1/heartbeat', init);
  } });
  assert.deepEqual(await view(), { deviceId: 'windows', online: true, lastSeen: 1000, health: { ...heartbeat, overview: { projects: 3, agents: 4, tasks: 5 } } });
  const workspace = await openWorkspace();
  assert.match(workspace, /الجهاز متصل/);
  assert.match(workspace, /<dt>المهام<\/dt><dd>5<\/dd>/);
  assert.doesNotMatch(workspace, /private-name|test-local-only/);
  now += 90_001;
  assert.deepEqual(await view(), { deviceId: 'windows', online: false, lastSeen: 1000, health: null });
});

test('authenticated Workspace requests one typed page and Windows returns only listed fields', async (t) => {
  let now = 0;
  const deviceToken = 'd'.repeat(64);
  const viewToken = 'v'.repeat(64);
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, now: () => now });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const paths = [];
  const heartbeat = () => sendHeartbeat({
    controlUrl: 'https://central.example', token: deviceToken, overviewToken: 'local-ui', shareCatalog: true,
    fetchImpl: async (url, options) => {
      paths.push(url);
      if (url.endsWith('/health')) return Response.json({ ok: true, version: '0.3.3', schemaVersion: 6 });
      if (url.endsWith('/overview')) return Response.json({ counts: { tasks: 1, agents: 1, projects: 1 } });
      if (url.endsWith('/tasks')) {
        assert.equal(options.headers['X-DRVO-Token'], 'local-ui');
        return Response.json({ tasks: [{ title: '<script>task</script>', status: 'needs-review', description: 'PRIVATE DETAIL' }] });
      }
      assert.equal(url, 'https://central.example/v1/heartbeat');
      assert.equal(options.headers['X-DRVO-Token'], undefined);
      assert.doesNotMatch(options.body, /PRIVATE DETAIL|local-ui/);
      return fetch(base + '/v1/heartbeat', options);
    },
  });
  const page = () => fetch(base + '/?view=tasks&page=0', {
    headers: { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') },
  }).then((r) => r.text());
  await heartbeat();
  assert.match(await page(), /تم طلب الصفحة/);
  await heartbeat();
  const workspace = await page();
  assert.match(workspace, /&lt;script&gt;task&lt;\/script&gt;/);
  assert.match(workspace, /needs-review/);
  assert.doesNotMatch(workspace, /PRIVATE DETAIL|<script>task/);
  assert.equal(paths.filter((path) => path.endsWith('/tasks')).length, 1);
  now += 90_001;
  assert.doesNotMatch(await page(), /needs-review|task&lt;/);
});

test('development and update pages remain authenticated and honest while Windows is offline', async (t) => {
  const deviceToken = 'd'.repeat(64);
  const viewToken = 'v'.repeat(64);
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const auth = { authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64') };
  for (const section of ['development', 'updates']) {
    assert.equal((await fetch(base + '/?section=' + section)).status, 401);
    const response = await fetch(base + '/?section=' + section, { headers: auth });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    const html = await response.text();
    assert.ok(html.includes('aria-current="page" href="/?section=' + section + '"'));
    assert.ok(html.includes('الجهاز غير متصل'));
    assert.ok(html.includes('https://github.com/tarek-saad-dev/DRVO-Agent-Control/releases'));
    assert.ok(!html.includes('http://127.0.0.1:47321/#/updates'));
    assert.ok(!html.includes(deviceToken) && !html.includes(viewToken));
    if (section === 'development') {
      assert.ok(html.includes('/actions'));
      assert.ok(html.includes('/pulls'));
    }
  }
  const beat = (payload) => fetch(base + '/v1/heartbeat', {
    method: 'POST', headers: { authorization: 'Bearer ' + deviceToken, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).then((r) => r.json());
  const health = { protocol: 1, backend: '0.3.3', schema: 6, database: 'ready', catalogEnabled: true };
  await beat(health);
  const page = await fetch(base + '/?section=updates&view=tasks', { headers: auth }).then((r) => r.text());
  assert.ok(page.includes('http://127.0.0.1:47321/#/updates'));
  assert.ok(page.includes('0.3.3'));
  assert.equal((await beat(health)).catalogRequest, undefined);
  const fallback = await fetch(base + '/?section=unknown', { headers: auth }).then((r) => r.text());
  assert.ok(fallback.includes('نظرة عامة'));
  assert.ok(!fallback.includes('unknown'));
});
