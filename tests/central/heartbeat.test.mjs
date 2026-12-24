import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createControlPlane } from '../../central/server.mjs';
import { sendHeartbeat, componentInventory, componentInventoryFromCache } from '../../backend/bridge/heartbeat.mjs';
import { createDevelopmentStatus } from '../../central/development-status.mjs';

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
  assert.equal(guest.status, 200);
  assert.doesNotMatch(await guest.text(), /الجهاز متصل|private-name/);
  const guestSection = await fetch(base + '/?section=overview');
  assert.equal(guestSection.status, 401);
  assert.match(guestSection.headers.get('www-authenticate'), /Basic realm="DRVO Workspace"/);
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

test('GitHub metadata is read-only, cached, bounded and fails closed without leaking credentials', async () => {
  let now = 1000, calls = 0, fail = false;
  const secret = 'private-read-fixture';
  const main = 'a'.repeat(40);
  const service = createDevelopmentStatus({ token: secret, now: () => now, fetchImpl: async (url, init) => {
    calls++;
    assert.ok(url.startsWith('https://api.github.com/repos/tarek-saad-dev/DRVO-Agent-Control/'));
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + secret);
    if (fail) return new Response('denied', { status: 403 });
    if (url.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: main }, secret });
    if (url.includes('/actions/')) return Response.json({ workflow_runs: [{ id: 123, head_sha: main, status: 'completed', conclusion: 'success', html_url: 'https://untrusted.invalid/' }] });
    return Response.json({ tag_name: 'v0.3.8', draft: false, prerelease: false, assets: [{ name: 'drvo-update.signed.json' }], body: secret });
  } });
  const [one, two] = await Promise.all([service(), service()]);
  assert.deepEqual(one, two);
  assert.equal(calls, 3);
  assert.equal(one.status, 'fresh');
  assert.equal(one.release.tag, 'v0.3.8');
  assert.equal(one.build.id, 123);
  assert.doesNotMatch(JSON.stringify(one), /private-read-fixture|untrusted.invalid/);
  await service();
  assert.equal(calls, 3);
  now += 300_001;
  fail = true;
  assert.equal((await service()).status, 'stale');
  assert.equal(calls, 6);
  await service();
  assert.equal(calls, 6);
  assert.deepEqual(await createDevelopmentStatus()(), { status: 'unconfigured' });
  const oversized = createDevelopmentStatus({ token: secret, fetchImpl: async () => new Response('x'.repeat(131073)) });
  assert.deepEqual(await oversized(), { status: 'unavailable' });
});

test('component report is negotiated, scoped, expiring and does not interrupt older control planes', async (t) => {
  let now = 1000;
  const deviceToken = 'd'.repeat(64), viewToken = 'v'.repeat(64);
  const sha = 'a'.repeat(40);
  const selected = { tag: 'v0.3.8', version: '0.3.8', commit: sha, credential: 'PRIVATE' };
  const current = { extension: selected, 'windows-backend': { ...selected, version: '0.3.3' }, 'windows-bridge': selected, workspace: selected };
  const localHealth = { ok: true, version: '0.3.3', schemaVersion: 6, runtimeCommit: sha };
  const report = componentInventory(current, selected, localHealth);
  assert.equal(report.extension.state, 'staged');
  assert.equal(report['windows-backend'].state, 'running');
  assert.equal(componentInventory(current, selected, { ...localHealth, runtimeCommit: null })['windows-backend'].state, 'restart-required');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|aaaaaaaaaa/);
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, vpsCommit: sha, now: () => now });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (payload, token = deviceToken) => fetch(base + '/v1/heartbeat', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal((await post({ componentReport: report })).status, 400);
  const calls = [];
  const beat = (old = false) => sendHeartbeat({
    controlUrl: 'https://central.example', token: deviceToken, overviewToken: 'local-only', shareCatalog: true,
    reportComponents: (health) => componentInventory(current, selected, health),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/health')) return Response.json(localHealth);
      if (url.endsWith('/overview')) return Response.json({ counts: { projects: 1, agents: 1, tasks: 1 } });
      const payload = JSON.parse(init.body);
      calls.push(payload);
      if (old) return Response.json({ accepted: true });
      return post(payload);
    },
  });
  await beat(true);
  assert.equal(calls.length, 1);
  await beat();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { componentReport: report });
  await beat();
  assert.equal(calls.length, 4);
  assert.equal((await post({ componentReport: report }, viewToken)).status, 401);
  assert.equal((await post({ componentReport: report })).status, 400);
  const page = () => fetch(base + '/?section=updates', { headers: {
    authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64'),
  } }).then((r) => r.text());
  assert.match(await page(), /v0\.3\.8/);
  assert.match(await page(), /aaaaaaa/);
  now += 90_001;
  assert.doesNotMatch(await page(), /v0\.3\.8/);
  assert.equal((await post({ componentReport: report })).status, 400);
});

test('authenticated development renders live metadata, never the read token', async (t) => {
  const secret = 'repo-read-secret';
  let count = 0;
  const server = createControlPlane({ deviceId: 'windows', deviceToken: 'd'.repeat(64), viewToken: 'v'.repeat(64),
    githubReadToken: secret, githubFetch: async (url) => {
      count++;
      if (url.includes('/git/ref/')) return Response.json({ object: { sha: 'b'.repeat(40) } });
      if (url.includes('/actions/')) return Response.json({ workflow_runs: [] });
      return Response.json({ tag_name: 'v0.3.8', draft: false, prerelease: false, assets: [] });
    } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/?section=development')).status, 401);
  assert.equal(count, 0);
  const auth = { authorization: 'Basic ' + Buffer.from('workspace:' + 'v'.repeat(64)).toString('base64') };
  const html = await fetch(base + '/?section=development', { headers: auth }).then((r) => r.text());
  assert.match(html, /bbbbbbb/);
  assert.match(html, /v0\.3\.8/);
  assert.doesNotMatch(html, /repo-read-secret/);
  assert.equal(count, 3);
  await fetch(base + '/?section=updates', { headers: auth });
  assert.equal(count, 3);
});

test('managed bridge can report its running version even with an older bootstrap launcher', async (t) => {
  const cache = await mkdtemp(path.join(tmpdir(), 'drvo-inventory-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const active = { sha256: 'f'.repeat(64), version: '0.3.9', tag: 'v0.3.9' };
  await writeFile(path.join(cache, 'current.json'), JSON.stringify({ current: { 'windows-bridge': active } }));
  const module = pathToFileURL(path.join(cache, 'packages', 'windows-bridge', active.sha256, 'backend', 'bridge', 'heartbeat.mjs')).href;
  assert.equal(componentInventoryFromCache(cache, null, module)['windows-bridge'].version, '0.3.9');
  assert.equal(componentInventoryFromCache(cache, null, 'file:///old-bootstrap.mjs')['windows-bridge'], null);
  assert.equal(componentInventoryFromCache(undefined, null), null);
});

test('hosted workflow links lead to existing local routes only while online', async (t) => {
  const deviceToken = 'd'.repeat(64), viewToken = 'v'.repeat(64);
  let now = 1000;
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, now: () => now });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (path = '/') => fetch(base + path, { headers: {
    authorization: 'Basic ' + Buffer.from('workspace:' + viewToken).toString('base64'),
  } }).then((r) => r.text());
  assert.doesNotMatch(await get(), /http:\/\/127\.0\.0\.1:47321\/#\/office/);
  assert.match(await get(), /section=development/);
  const response = await fetch(base + '/v1/heartbeat', { method: 'POST', headers: {
    authorization: 'Bearer ' + deviceToken, 'content-type': 'application/json',
  }, body: JSON.stringify({ protocol: 1, backend: '0.3.3', schema: 6, database: 'ready', catalogEnabled: true }) });
  assert.equal(response.status, 200);
  const html = await get();
  for (const route of ['office', 'execution', 'inbox', 'meetings', 'memory', 'knowledge', 'notifications', 'system']) {
    assert.ok(html.includes('http://127.0.0.1:47321/#/' + route), route);
  }
  const local = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  for (const [view, route] of Object.entries({ projects: 'projects', agents: 'team', tasks: 'tasks', conversations: 'conversations', memory: 'knowledge', approvals: 'execution', plans: 'execution' })) {
    const page = await get('/?view=' + view + '&page=1');
    assert.ok(page.includes('http://127.0.0.1:47321/#/' + route));
    assert.ok(page.includes('href="/?view=' + view + '&amp;page=1">تحديث الحالة'));
    assert.ok(local.includes('href="#/' + route + '"'));
  }
  now += 90_001;
  assert.doesNotMatch(await get('/?view=tasks'), /http:\/\/127\.0\.0\.1:47321\/#\/tasks/);
});

test('local navigation highlights detail parents, avoids duplicate loads and never marks disconnected as healthy', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const active = html.slice(html.indexOf('function activeWorkspaceRoute('), html.indexOf('function cur(){'));
  const cls = html.slice(html.indexOf('function cls('), html.indexOf('function pill('));
  const nav = html.match(/function nav\(hash\)\{[^\n]+\}/)[0];
  let loads = 0;
  const ctx = { location: { hash: '#/projects' }, route: () => loads++ };
  runInNewContext(active + '\n' + cls + '\n' + nav, ctx);
  assert.equal(ctx.activeWorkspaceRoute('#/agent/x?tab=memory'), '#/team');
  assert.equal(ctx.activeWorkspaceRoute('#/task/x'), '#/tasks');
  assert.equal(ctx.activeWorkspaceRoute('#/meetings'), '#/meetings');
  assert.equal(ctx.cls('disconnected'), 'bad');
  assert.equal(ctx.cls('unverified'), 'bad');
  assert.equal(ctx.cls('connected'), 'ok');
  assert.equal(ctx.cls('needs-review'), 'warn');
  ctx.nav('#/tasks');
  assert.equal(loads, 0);
  assert.equal(ctx.location.hash, '#/tasks');
  ctx.nav('#/tasks');
  assert.equal(loads, 1);
});
