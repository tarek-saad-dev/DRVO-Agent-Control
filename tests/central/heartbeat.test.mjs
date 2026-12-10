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
  assert.equal((await request('/v1/device', deviceToken)).status, 401);
  const heartbeat = { protocol: 1, backend: '0.3.3', schema: 6, database: 'ready' };
  const post = (token, data) => request('/v1/heartbeat', token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  assert.equal((await post(viewToken, heartbeat)).status, 401);
  assert.equal((await post(deviceToken, { ...heartbeat, conversation: 'private' })).status, 400);
  assert.equal((await request('/v1/execute', deviceToken, { method: 'POST' })).status, 404);
  await sendHeartbeat({ controlUrl: 'https://central.example', token: deviceToken, fetchImpl: async (url, init) => {
    if (url === 'http://127.0.0.1:47321/health') {
      return Response.json({ ok: true, version: '0.3.3', schemaVersion: 6, database: 'local-name' });
    }
    assert.equal(url, 'https://central.example/v1/heartbeat');
    return fetch(base + '/v1/heartbeat', init);
  } });
  assert.deepEqual(await view(), { deviceId: 'windows', online: true, lastSeen: 1000, health: heartbeat });
  now += 90_001;
  assert.deepEqual(await view(), { deviceId: 'windows', online: false, lastSeen: 1000, health: null });
});
