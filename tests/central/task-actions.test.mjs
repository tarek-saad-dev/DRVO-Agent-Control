import test from 'node:test';
import assert from 'node:assert/strict';
import { createControlPlane } from '../../central/server.mjs';
import { sendHeartbeat } from '../../backend/bridge/heartbeat.mjs';

test('remote manager changes task status once through the local backend; unknown outcomes are held', async (t) => {
  const deviceToken = 'd'.repeat(64);
  const viewToken = 'v'.repeat(64);
  const managerToken = 'm'.repeat(64);
  const origin = 'https://agents.drvotech.com';
  const server = createControlPlane({ deviceId: 'windows', deviceToken, viewToken, managerToken });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const auth = (user, token) => 'Basic ' + Buffer.from(user + ':' + token).toString('base64');
  const manager = auth('manager', managerToken);
  const viewer = auth('workspace', viewToken);
  const get = (path = '/?view=tasks', authorization = manager) =>
    fetch(base + path, { headers: { authorization } }).then((response) => response.text());
  const post = (choice, status, authorization = manager, source = origin, prerequisite) =>
    fetch(base + '/', { method: 'POST', redirect: 'manual', headers: { authorization, origin: source },
      body: new URLSearchParams({ choice, operation: status, ...(prerequisite ? { prerequisite } : {}) }) });
  let status = 'in-progress';
  let uncertain = false;
  let taskOperations;
  const writes = [];
  const preparations = [];
  const dependencies = [];
  const plans = [];
  const beat = () => sendHeartbeat({
    controlUrl: origin, token: deviceToken, overviewToken: 'local-only',
    shareCatalog: true, allowTaskActions: true,
    fetchImpl: async (url, init) => {
      switch (url) {
        case 'http://127.0.0.1:47321/health':
          return Response.json({ ok: true, version: '0.3.3', schemaVersion: 6, taskOperations });
        case 'http://127.0.0.1:47321/overview':
          return Response.json({ counts: { projects: 1, agents: 1, tasks: 1 } });
        case 'http://127.0.0.1:47321/execution':
          return Response.json({ todo: { plans: [{ planId: 7, title: 'Approved plan', status: 'approved', prompt: 'PRIVATE PLANNER PROMPT' }] } });
        case 'http://127.0.0.1:47321/manage/ai/plan/apply':
          plans.push(JSON.parse(init.body));
          return Response.json({ ok: true, created: 2, taskIds: ['ui:test1', 'ui:test2'] });
        case 'http://127.0.0.1:47321/tasks':
          return Response.json({ tasks: [
            { taskId: 'ui:task1', title: 'Test task', status },
            { taskId: 'ui:task2', title: 'Earlier task', status: 'completed' },
          ] });
        case 'http://127.0.0.1:47321/manage/task/dependency':
          dependencies.push(JSON.parse(init.body));
          return Response.json({ ok: true });
        case 'http://127.0.0.1:47321/manage/task/execute':
          preparations.push(JSON.parse(init.body));
          return Response.json({ requestId: 7, prompt: 'PRIVATE LOCAL PROMPT' });
        case 'http://127.0.0.1:47321/manage/task/status': {
          assert.equal(init.headers['X-DRVO-Token'], 'local-only');
          assert.equal(init.headers.origin, 'http://127.0.0.1:47321');
          const command = JSON.parse(init.body);
          writes.push(command);
          assert.equal(command.expectedStatus, status);
          if (uncertain) throw new Error('connection lost');
          status = command.status;
          return Response.json({ ok: true });
        }
        case origin + '/v1/heartbeat':
          assert.equal(init.headers['X-DRVO-Token'], undefined);
          assert.doesNotMatch(init.body, /PRIVATE LOCAL PROMPT|PRIVATE PLANNER PROMPT|ui:test1/);
          return fetch(base + '/v1/heartbeat', init);
        default:
          throw new Error('unapproved endpoint');
      }
    },
  });
  const choiceOf = (html) => html.match(/name="choice" value="([^"]+)"/)?.[1];
  await beat();
  await get();
  await beat();
  assert.equal(choiceOf(await get()), undefined);
  taskOperations = 1;
  await beat();
  await get();
  await beat();
  assert.equal(choiceOf(await get('/?view=tasks', viewer)), undefined);
  assert.doesNotMatch(await get(), /ui:task1/);
  const prepare = await post(choiceOf(await get()), 'prepare-execution');
  assert.equal(prepare.status, 303);
  await beat();
  assert.deepEqual(preparations, [{ taskId: 'ui:task1', expectedStatus: 'in-progress' }]);
  assert.match(await get(prepare.headers.get('location')), /تم تطبيق الإجراء/);
  await beat();
  const dependencyPage = await get();
  const dependencyChoice = choiceOf(dependencyPage);
  const prerequisite = dependencyPage.match(/<option value="([^"]+)">Earlier task<\/option>/)?.[1];
  assert.ok(prerequisite);
  assert.equal((await post(dependencyChoice, 'add-dependency', manager, origin, dependencyChoice)).status, 409);
  const linked = await post(dependencyChoice, 'add-dependency', manager, origin, prerequisite);
  assert.equal(linked.status, 303);
  await beat();
  assert.deepEqual(dependencies, [{ taskId: 'ui:task1', dependsOn: 'ui:task2', expectedStatus: 'in-progress' }]);
  assert.match(await get(linked.headers.get('location')), /تم تطبيق الإجراء/);
  await beat();
  const choice = choiceOf(await get());
  assert.ok(choice);
  assert.equal((await post(choice, 'blocked', viewer)).status, 401);
  assert.equal((await post(choice, 'blocked', manager, 'https://elsewhere.example')).status, 403);
  assert.equal((await post(choice, 'approved')).status, 409);
  const accepted = await post(choice, 'blocked');
  assert.equal(accepted.status, 303);
  assert.equal((await post(choice, 'blocked')).status, 409);
  await beat();
  await beat();
  assert.deepEqual(writes, [{
    taskId: 'ui:task1', status: 'blocked', expectedStatus: 'in-progress', note: 'Changed from hosted Workspace',
  }]);
  assert.match(await get(accepted.headers.get('location')), /تم تطبيق الإجراء/);

  await beat();
  const second = choiceOf(await get());
  assert.ok(second);
  uncertain = true;
  const possiblyApplied = await post(second, 'needs-review');
  assert.equal(possiblyApplied.status, 303);
  await beat();
  await beat();
  assert.equal(writes.length, 2);
  assert.match(await get(possiblyApplied.headers.get('location')), /نتيجة التغيير غير مؤكدة/);
  await beat();
  assert.equal((await post(choiceOf(await get()), 'needs-review')).status, 409);

  await get('/?view=plans');
  await beat();
  const planChoice = choiceOf(await get('/?view=plans'));
  assert.ok(planChoice);
  assert.equal((await post(planChoice, 'blocked')).status, 409);
  const plan = await post(planChoice, 'apply-plan');
  assert.equal(plan.status, 303);
  await beat();
  assert.deepEqual(plans, [{ planId: 7 }]);
  assert.match(await get(plan.headers.get('location')), /تم تطبيق الإجراء/);
});
