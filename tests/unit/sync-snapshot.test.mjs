import test from 'node:test';
import assert from 'node:assert/strict';

test('nearby storage changes retain all dirty categories in one ordered snapshot batch',async()=>{
  const local={},session={};let changed;
  const area=o=>({
    async get(k){const keys=Array.isArray(k)?k:[k];return Object.fromEntries(keys.filter(x=>Object.hasOwn(o,x)).map(x=>[x,o[x]]));},
    async set(v){Object.assign(o,v);}
  });
  globalThis.chrome={storage:{local:area(local),session:area(session),onChanged:{addListener(fn){changed=fn;}}}};
  globalThis.fetch=async()=>{throw Error('offline fixture');};
  const sync=await import('../../src/lib/sync.js');
  sync.startSync();
  // Let empty startup sync complete; no real network or Chrome profile.
  await new Promise(resolve=>setTimeout(resolve,30));
  local.agents=[{id:'worker',name:'Worker',project:'P',conversationId:'fixture',targetId:'chatgpt',connection:'connected'}];
  local.settings={liveEnabled:false,theme:'dark'};
  local['orchestrator.v2']={projects:{p:{id:'p'}},tasks:{}};
  changed({agents:{newValue:local.agents}},'local');
  changed({'orchestrator.v2':{newValue:local['orchestrator.v2']}},'local');
  changed({settings:{newValue:local.settings}},'local');
  const deadline=Date.now()+4000;
  while((local.syncOutbox||[]).filter(e=>['agent.upsert','settings.upsert','orchestrator.snapshot'].includes(e.type)).length<3&&Date.now()<deadline)
    await new Promise(resolve=>setTimeout(resolve,25));
  const events=(local.syncOutbox||[]).filter(e=>['agent.upsert','settings.upsert','orchestrator.snapshot'].includes(e.type));
  assert.deepEqual(events.map(e=>e.type),['agent.upsert','settings.upsert','orchestrator.snapshot']);
  assert.equal(events[0].payload.agentId,'worker');
  assert.equal(events[1].payload.value.liveEnabled,undefined);
  assert.equal(events[2].payload.state.projects.p.id,'p');
});
