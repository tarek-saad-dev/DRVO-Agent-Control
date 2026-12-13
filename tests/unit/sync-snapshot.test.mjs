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

test('failed snapshot is retried from current state after outbox recovery without another storage event',async()=>{
  const local={},session={};let changed;
  let fail=true;
  const area=(o,isLocal=false)=>({
    async get(k){const keys=Array.isArray(k)?k:[k];return Object.fromEntries(keys.filter(x=>Object.hasOwn(o,x)).map(x=>[x,o[x]]));},
    async set(v){
      if(isLocal&&fail&&v.syncOutbox?.some(e=>e.type==='orchestrator.snapshot'))throw Error('fixture write failure');
      Object.assign(o,v);
    }
  });
  local.backendToken='fixture-token'.repeat(4);
  local['orchestrator.v2']={run:'paused'};
  globalThis.chrome={storage:{local:area(local,true),session:area(session),onChanged:{addListener(fn){changed=fn;}}}};
  const applied=[];
  globalThis.fetch=async(url,init)=>({ok:true,json:async()=>({results:JSON.parse(init.body).events.map(e=>{
    if(e.type==='orchestrator.snapshot')applied.push(e.payload.state.run);
    return {key:e.key,status:'applied'};
  })})});
  const sync=await import('../../src/lib/sync.js?snapshot-recovery');
  sync.startSync();
  const wait=async(predicate)=>{
    const deadline=Date.now()+5000;
    while(!predicate()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
    assert.ok(predicate(),'fixture condition timed out');
  };
  await wait(()=>local.syncQueueFault?.reason==='outbox-write-failed');
  assert.equal((local.syncOutbox||[]).length,0);
  // Recovery must read the latest source rather than replay a stale rejected payload.
  local['orchestrator.v2']={run:'stopped'};
  fail=false;
  await sync.flush();
  await wait(()=>local.syncOutbox?.some(e=>e.type==='orchestrator.snapshot')||applied.length>0);
  await sync.flush();
  assert.deepEqual(applied,['stopped']);
  assert.equal((local.syncOutbox||[]).length,0);
  // A generic loss warning may include unrelated rejected events; never clear it here.
  assert.equal(local.syncQueueFault.reason,'outbox-write-failed');
  assert.equal(typeof changed,'function');
});
