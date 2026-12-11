import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWorkspaceGroup, workspaceAgentGroups, workspaceGroupOptions } from '../../src/lib/workspace-groups.js';
import { setAgentWorkspaceGroup } from '../../src/lib/registry.js';

test('workspace groups deduplicate case and whitespace without mutating real project assignments', () => {
  const input = [{ id:'1', name:'C', project:'cut salon' }, { id:'2', name:'B', project:'Cut Salon' }, { id:'3', name:'A', project:'Default' }, { id:'4', name:'D', project:'Default', workspaceProject:' CUT  SALON ' }];
  const before = structuredClone(input);
  const g = workspaceAgentGroups(input, ['Cut Salon']);
  assert.deepEqual(g.map(x => [x.name, x.agents.map(a => a.id)]), [['Cut Salon', ['2','1','4']], ['Default', ['3']]]);
  assert.deepEqual(input, before);
  assert.deepEqual(workspaceGroupOptions(input, ['Cut Salon','Opal']), ['Cut Salon','Default','Opal']);
  assert.equal(normalizeWorkspaceGroup('  '), 'Default');
  assert.throws(() => normalizeWorkspaceGroup('x'.repeat(61)));
  assert.throws(() => normalizeWorkspaceGroup({name:'x'}));
});

test('editing one card changes only its display group, persists, rejects unknown agents and supports moving back to Default', async () => {
  const original = [{ id:'one', name:'Agent', project:'Default', conversationId:'fixture', conversationUrl:'fixture-url', tabId:21, review:{reason:'keep'}, lastLiveSubmitAt:123, environment:'Production' }, {id:'two',name:'Other',project:'Default'}];
  const memory = {agents: structuredClone(original), autoContinue:{one:{enabled:true,maxCycles:5}}, settings:{selectedAgentId:'one'}};
  const initial = structuredClone(memory);
  globalThis.chrome = {storage:{local:{
    get: async key => ({[key]: structuredClone(memory[key])}),
    set: async patch => Object.assign(memory, structuredClone(patch)),
  }}};
  try {
    await setAgentWorkspaceGroup('one', ' Opal Poolside ');
    assert.deepEqual(memory.agents[0], {...original[0],workspaceProject:'Opal Poolside'});
    assert.deepEqual(memory.agents[1], original[1]);
    assert.deepEqual(memory.autoContinue, initial.autoContinue);
    assert.deepEqual(memory.settings, initial.settings);
    await assert.rejects(setAgentWorkspaceGroup('missing','Other'), /agent-not-found/);
    await setAgentWorkspaceGroup('one','');
    assert.deepEqual(memory.agents[0], {...original[0],workspaceProject:'Default'});
  } finally { delete globalThis.chrome; }
});
