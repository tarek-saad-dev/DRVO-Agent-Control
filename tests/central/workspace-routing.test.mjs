import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('local Workspace separates route ids from query parameters', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const route = html.match(/function route\(\)\{[\s\S]*?\n\}/)[0];
  const qparam = html.match(/function qparam\(k\)\{[^\n]+\}/)[0];
  const names = ['dashboardView','executionView','systemView','updatesView','notificationsView','home','projectsView','tasksView',
    'teamView','officeView','inboxView','meetingsView','knowledgeView','conversations','importer','projectView',
    'taskView','meetingView','agent','conv','results'];
  const context = {
    location: { hash: '' }, URLSearchParams,
    ...Object.fromEntries(names.map((name) => [name, (id) => [name, id]])),
  };
  runInNewContext(route + '\n' + qparam, context);
  for (const [hash, name, id] of [
    ['#/system?panel=updates', 'systemView', undefined],
    ['#/updates?component=workspace', 'updatesView', undefined],
    ['#/task/task%2Fone?from=inbox', 'taskView', 'task/one'],
    ['#/agent/a%3Fb?tab=messages', 'agent', 'a?b'],
    ['#/meeting/18?tab=items', 'meetingView', '18'],
    ['#/meeting/%2F..%2Fsettings', 'home', undefined],
    ['#/conv/%ZZ?tab=messages', 'home', undefined],
  ]) {
    context.location.hash = hash;
    assert.deepEqual(context.route(), [name, id]);
  }
  context.location.hash = '#/tasks?q=agent+one%3F&tab=mine';
  assert.equal(context.qparam('q'), 'agent one?');
  assert.equal(context.qparam('tab'), 'mine');
});
