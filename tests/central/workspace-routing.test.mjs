import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('local Workspace separates route ids from query parameters', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const route = html.match(/function route\(\)\{[\s\S]*?\n\}/)[0];
  const qparam = html.match(/function qparam\(k\)\{[^\n]+\}/)[0];
  const names = ['dashboardView','executionView','managementView','systemView','updatesView','notificationsView','home','memoryView','projectsView','tasksView',
    'teamView','officeView','inboxView','meetingsView','knowledgeView','conversations','importer','projectView',
    'taskView','meetingView','agent','conv','results'];
  const context = {
    location: { hash: '' }, URLSearchParams,
    ...Object.fromEntries(names.map((name) => [name, (id) => [name, id]])),
  };
  runInNewContext(route + '\n' + qparam, context);
  for (const [hash, name, id] of [
    ['#/system?panel=updates', 'systemView', undefined],
    ['#/management?project=p1', 'managementView', undefined],
    ['#/memory?agent=a1', 'memoryView', undefined],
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

test('agent directory filters by stable project id, role, archive and observed status', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const helpers = html.slice(html.indexOf('function teamAgentState('), html.indexOf('function teamView(){'));
  const ctx = {};
  runInNewContext(helpers, ctx);
  const team = [
    { agentId: 'A', projectId: 'p1', projectName: 'Same', name: 'Engineer', role: 'developer', status: 'connected', execution: 'running' },
    { agentId: 'B', projectId: 'p2', projectName: 'Same', name: 'مشرف', role: 'supervisor', status: 'disconnected', execution: 'running' },
    { agentId: 'C', projectId: 'p1', projectName: 'Same', name: 'Old', role: null, archivedAt: '2026-01-01' },
    { agentId: 'D', projectId: 'p1', projectName: 'Same', name: 'Unknown', status: 'active', execution: 'running' },
  ];
  const joined = ctx.mergeTeamAgents(team, { agents: [
    { agentId: 'a', projectId: 'p1', connection: 'connected', execution: 'running', currentTask: 'Build' },
    { agentId: 'B', projectId: 'p1', connection: 'connected', execution: 'running', currentTask: 'wrong project' },
  ] });
  assert.equal(joined[0].live.currentTask, 'Build');
  assert.equal(joined[1].live, null);
  assert.equal(ctx.teamAgentState(joined[0]), 'working');
  assert.equal(ctx.teamAgentState(joined[1]), 'offline');
  assert.equal(ctx.teamAgentState(joined[2]), 'archived');
  assert.equal(ctx.teamAgentState(joined[3]), 'unknown');
  assert.equal(ctx.teamAgentState({ status: 'connected', readiness: 'ready', live: { blocked: 1 } }), 'blocked');
  const ids = (f) => Array.from(ctx.filterTeamAgents(joined, f), a => a.agentId);
  assert.deepEqual(ids({ archive: 'active', project: 'p1' }), ['A', 'D']);
  assert.deepEqual(ids({ archive: 'archived', role: 'unassigned' }), ['C']);
  assert.deepEqual(ids({ archive: 'all', query: 'مشرف' }), ['B']);
  assert.deepEqual(ids({ archive: 'all', query: 'BUILD' }), ['A']);
  assert.deepEqual(ids({ archive: 'active', state: 'offline' }), ['B']);
  assert.deepEqual(ids({ archive: 'all', role: 'developer' }), ['A']);
  assert.equal(ctx.mergeTeamAgents(team, null)[0].live, null);
});

test('office room grouping is project scoped, scales beyond a fixed desk grid and filters attention honestly', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const helpers = html.slice(html.indexOf('function teamAgentState('), html.indexOf('function teamView(){'));
  const office = html.slice(html.indexOf('function officeRooms('), html.indexOf('function officeView(){'));
  const ctx = {};
  runInNewContext(helpers + '\n' + office, ctx);
  const projects = [{ projectId: 'A', name: 'Same' }, { projectId: 'B', name: 'Same' }, { projectId: 'C', name: 'Empty' }];
  const agents = Array.from({length: 15}, (_, i) => ({ agentId: String(i), projectId: 'a', name: 'Agent '+i, connection: 'connected', readiness: 'ready' }));
  agents.push({ agentId: 'x', projectId: 'B', name: 'Blocked', connection: 'connected', blocked: 1, currentTask: 'Repair' },
    { agentId: 'y', projectId: 'missing', name: 'Orphan' }, { agentId: 'z', projectId: 'B', name: 'Archived', archivedAt: '2026-01-01' });
  const rooms = ctx.officeRooms({projects, agents}, {});
  assert.deepEqual(Array.from(rooms, r => [r.project.projectId,r.agents.length]), [['A',15],['B',1],['C',0]]);
  assert.deepEqual(Array.from(ctx.officeRooms({projects,agents},{attention:true}), r => r.project.projectId), ['B']);
  assert.deepEqual(Array.from(ctx.officeRooms({projects,agents},{query:'repair'}), r => r.project.projectId), ['B']);
  assert.deepEqual(Array.from(ctx.officeRooms({projects,agents},{project:'C'}), r => r.project.projectId), ['C']);
});

test('management candidates are scoped to the project, role, active status and independent reviewer', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function managementCandidates('), html.indexOf('function managementView(){'));
  const ctx = {};
  runInNewContext(code, ctx);
  const agents = [
    {agentId:'A',projectId:'p1',role:'supervisor'},
    {agentId:'B',projectId:'P1',role:'reviewer'},
    {agentId:'C',projectId:'p2',role:'supervisor'},
    {agentId:'D',projectId:'p1',role:'executor'},
    {agentId:'E',projectId:'p1',role:'supervisor',archivedAt:'2026-01-01'},
    {agentId:'F',projectId:'p1',role:'project-manager'},
  ];
  const ids = (roles, excluded) => Array.from(ctx.managementCandidates(agents,'p1',roles,excluded), a=>a.agentId);
  assert.deepEqual(ids(['supervisor','reviewer'],'a'),['B']);
  assert.deepEqual(ids(['project-manager'],null),['F']);
  assert.deepEqual(ids(['supervisor'],'a'),[]);
});

test('memory agent selector excludes archived agents and keeps project scope', () => {
  const html = readFileSync(new URL('../../backend/ui/index.html', import.meta.url), 'utf8');
  const ctx = {};
  runInNewContext(html.slice(html.indexOf('function memoryAgents('),html.indexOf('function memoryView(){')),ctx);
  const agents=[{agentId:'a',projectId:'P1'},{agentId:'b',projectId:'p2'},{agentId:'c',projectId:'p1',archivedAt:'2026-01-01'}];
  assert.deepEqual(Array.from(ctx.memoryAgents(agents,'p1'),a=>a.agentId),['a']);
  assert.deepEqual(Array.from(ctx.memoryAgents(agents,''),a=>a.agentId),['a','b']);
});
