import { test } from 'node:test';
import assert from 'node:assert/strict';

function mkChrome() {
  const local = {}; const session = {};
  const area = (o) => ({
    async get(k) { if (k == null) return { ...o }; const ks = Array.isArray(k) ? k : [k]; const r = {}; for (const x of ks) if (x in o) r[x] = o[x]; return r; },
    async set(v) { Object.assign(o, v); },
  });
  return { storage: { local: area(local), session: area(session), onChanged: { addListener() {} } }, _local: local, _session: session };
}

test('outbox: queued, sent in order, dropped once stored; offline keeps events', async () => {
  globalThis.chrome = mkChrome();
  const sent = [];
  let online = false;
  globalThis.fetch = async (url, init) => {
    if (!online) throw new Error('down');
    const ev = JSON.parse(init.body).events; sent.push(...ev.map((e) => e.key));
    return { ok: true, json: async () => ({ results: ev.map((e) => ({ key: e.key, status: 'applied' })) }) };
  };
  const sync = await import('../../src/lib/sync.js?a');
  await sync.enqueue('message.append', { a: 1 }, 'k1');
  await sync.enqueue('message.append', { a: 2 }, 'k2');
  await sync.enqueue('message.append', { a: 2 }, 'k2'); // same key twice -> once
  await sync.flush();
  assert.equal(chrome._local.syncOutbox.length, 2, 'kept while offline');
  online = true;
  await sync.flush();
  assert.deepEqual(sent, ['k1', 'k2']);
  assert.equal(chrome._local.syncOutbox.length, 0);
});

test('permanently failing event is dropped after bounded tries, later events still go through', async () => {
  globalThis.chrome = mkChrome();
  globalThis.fetch = async (url, init) => {
    const ev = JSON.parse(init.body).events; const out = [];
    for (const e of ev) { if (e.key === 'bad') { out.push({ key: e.key, status: 'failed', error: 'agent-unknown' }); break; } out.push({ key: e.key, status: 'applied' }); }
    return { ok: true, json: async () => ({ results: out }) };
  };
  const sync = await import('../../src/lib/sync.js?b');
  await sync.enqueue('x', {}, 'bad'); await sync.enqueue('x', {}, 'good');
  for (let i = 0; i < 6; i++) await sync.flush();
  assert.equal(chrome._local.syncOutbox.length, 0);
});

test('recorder: verified prompt becomes message + command; unknown outcome has no message; replies deduped by hash', async () => {
  globalThis.chrome = mkChrome();
  chrome._local.agents = [{ id: 'a1', name: 'seo', project: 'P', conversationId: 'c1', conversationUrl: 'https://chatgpt.com/c/c1', targetId: 'chatgpt', connection: 'connected', createdAt: 1 }];
  globalThis.fetch = async () => { throw new Error('down'); };
  const sync = await import('../../src/lib/sync.js?c');
  await sync.recordEngineEvent({ kind: 'prompt', agentId: 'a1', command: 'كمل تنفيذ', result: { status: 'verified' }, at: 10 });
  await sync.recordEngineEvent({ kind: 'prompt', agentId: 'a1', command: 'x', result: { status: 'unknown', code: 'unknown-outcome' }, at: 20 });
  await sync.recordEngineEvent({ kind: 'replies', agentId: 'a1', conversationId: 'c1', conversationUrl: 'u', replies: ['r1', 'r1', 'r2'], at: 30 });
  const types = chrome._local.syncOutbox.map((e) => e.type);
  assert.equal(types.filter((t) => t === 'message.append').length, 3); // 1 prompt + 2 distinct replies
  assert.equal(types.filter((t) => t === 'command.record').length, 2);
  const unknown = chrome._local.syncOutbox.find((e) => e.type === 'command.record' && e.payload.status === 'unknown');
  assert.equal(unknown.payload.messageClientKey, null);
});

test('rolloverText includes stored memory and stays bounded', async () => {
  const { rolloverText } = await import('../../src/lib/auto-continue.js');
  const t = rolloverText(['a', 'b'], 'كمل تنفيذ', { checkpoint: { nextAction: 'step 3' }, openTasks: [{ title: 'T', status: 'open' }], decisions: [{ decision: 'D' }] });
  assert.ok(t.includes('step 3') && t.includes('- T (open)') && t.includes('- D') && t.endsWith('كمل تنفيذ'));
  assert.ok(rolloverText(['x'.repeat(20000)], 'p', null).length < 9000);
});

test('activity log entries and runtime state are queued once, readiness unknowns kept', async () => {
  globalThis.chrome = mkChrome();
  chrome._local.agents = [{ id: 'a1', conversationId: 'c1', connection: 'connected' }];
  chrome.storage.session.set({ promptReadiness: { a1: { status: 'NOT_READY', at: 1 } } });
  globalThis.fetch = async () => { throw new Error('down'); };
  const sync = await import('../../src/lib/sync.js?d');
  const e = { t: 5, event: 'submission.verified', agentId: 'a1', msg: 'ok', level: 'info' };
  await sync.recordLog(e, {}); await sync.recordLog(e, {});
  await sync.syncRuntime(); await sync.syncRuntime();
  const types = chrome._local.syncOutbox.map((x) => x.type);
  assert.equal(types.filter((t) => t === 'event.log').length, 1);
  assert.equal(types.filter(t => t === 'agent.upsert').length, 1);
  assert.ok(types.indexOf('agent.upsert') < types.indexOf('runtime.state'));
  assert.equal(types.filter((t) => t === 'runtime.state').length, 1);
  assert.equal(chrome._local.syncOutbox.find((x) => x.type === 'runtime.state').payload.readiness, 'NOT_READY');
});

test('token: pairs once while the window is open, sends X-DRVO-Token, drops it on 401', async () => {
  const c = mkChrome(); c.storage.local.remove = async (k) => { delete c._local[k]; }; globalThis.chrome = c;
  const TOKEN = 't'.repeat(64);
  let open = false, rotated = false; const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const h = init.headers || {};
    if (url.endsWith('/pair')) return open ? { ok: true, status: 200, json: async () => ({ token: TOKEN }) } : { ok: false, status: 403, json: async () => ({}) };
    seen.push(h['X-DRVO-Token'] || null);
    if (rotated || h['X-DRVO-Token'] !== TOKEN) return { ok: false, status: 401, json: async () => ({}) };
    const ev = JSON.parse(init.body).events; return { ok: true, status: 200, json: async () => ({ results: ev.map((e) => ({ key: e.key, status: 'applied' })) }) };
  };
  const sync = await import('../../src/lib/sync.js?tok');
  await sync.enqueue('message.append', { a: 1 }, 'tk1');
  await sync.flush();
  assert.equal(chrome._local.syncOutbox.length, 1, 'unpaired: kept, nothing lost');
  assert.equal(c._session.syncStatus?.error, 'unpaired');
  open = true;
  await sync.flush();
  assert.equal(chrome._local.backendToken, TOKEN);
  assert.equal(chrome._local.syncOutbox.length, 0);
  assert.equal(seen.at(-1), TOKEN);
  // backend rotated its token -> 401 -> token dropped (re-pair needed), events kept
  rotated = true; open = false;
  await sync.enqueue('message.append', { a: 2 }, 'tk2');
  await sync.flush();
  assert.equal(chrome._local.backendToken, undefined);
  assert.equal(chrome._local.syncOutbox.length, 1);
});

test('durable failed head stays queued after retry bound; ordered recovery uses same keys', async()=>{
  globalThis.chrome=mkChrome();
  let healthy=false; const sent=[];
  globalThis.fetch=async(url,init)=>{
    const batch=JSON.parse(init.body).events;
    sent.push(batch.map(x=>x.key));
    return {ok:true,json:async()=>({results:healthy?batch.map(e=>({key:e.key,status:'applied'})):[{key:batch[0].key,status:'failed',error:'temporary-db-error'}]})};
  };
  const sync=await import('../../src/lib/sync.js?durable');
  await sync.enqueue('message.append',{content:'accepted result'},'result');
  await sync.enqueue('orchestrator.snapshot',{state:{run:'paused'}},'state');
  for(let i=0;i<6;i++)await sync.flush();
  assert.deepEqual(chrome._local.syncOutbox.map(e=>e.key),['result','state']);
  assert.equal(chrome._session.syncStatus.state,'blocked');
  assert.equal(chrome._session.syncStatus.blockedEvent.key,'result');
  assert.equal(chrome._local.syncOutbox[0].tries,5);
  healthy=true;await sync.flush();
  assert.deepEqual(sent.at(-1),['result','state']);
  assert.equal(chrome._local.syncOutbox.length,0);
  assert.equal(chrome._session.syncStatus.state,'synced');
  assert.equal(chrome._session.syncStatus.blockedEvent,null);
});

test('capacity never evicts durable records; only diagnostic records may make room',async()=>{
  globalThis.chrome=mkChrome();
  globalThis.fetch=async()=>{throw Error('offline');};
  const sync=await import('../../src/lib/sync.js?capacity');
  const box=Array.from({length:3000},(_,i)=>({type:'message.append',key:'m'+i,payload:{},tries:0}));
  chrome._local.syncOutbox=box;
  assert.equal(await sync.enqueue('message.append',{},'new'),false);
  assert.deepEqual(chrome._local.syncOutbox.map(e=>e.key),box.map(e=>e.key));
  assert.equal(chrome._local.syncQueueFault.reason,'outbox-capacity');
  box[100]={type:'event.log',key:'diag',payload:{audit:false},tries:0};
  assert.equal(await sync.enqueue('message.append',{},'new'),true);
  assert.equal(chrome._local.syncOutbox.length,3000);
  assert.equal(chrome._local.syncOutbox.some(e=>e.key==='diag'),false);
  assert.equal(chrome._local.syncOutbox.at(-1).key,'new');
  assert.equal(chrome._local.syncOutbox[0].key,'m0');
});

test('malformed receipts cannot remove records or spin the flush loop',async()=>{
  globalThis.chrome=mkChrome();
  let count=0;
  globalThis.fetch=async(url,init)=>{if(url.endsWith('/pair'))return {ok:false};count++;return {ok:true,json:async()=>({results:[{key:'not-the-sent-key',status:'applied'}]})};};
  const sync=await import('../../src/lib/sync.js?receipt');
  await sync.enqueue('message.append',{},'expected');
  await sync.flush();
  assert.equal(count,1);
  assert.equal(chrome._local.syncOutbox[0].key,'expected');
  assert.equal(chrome._session.syncStatus.error,'invalid-sync-receipts');
});

test('local acknowledgement write failure retains receipt keys; next flush deduplicates committed batch',async()=>{
  const c=mkChrome();globalThis.chrome=c;
  c._local.backendToken='fixture-token'.repeat(4);
  let failWrite=false;
  const set=c.storage.local.set.bind(c.storage.local);
  c.storage.local.set=async v=>{
    if(failWrite&&Object.hasOwn(v,'syncOutbox'))throw Error('fixture quota/write failure');
    await set(v);
  };
  const committed=new Set(),attempts=[];
  globalThis.fetch=async(url,init)=>{
    const batch=JSON.parse(init.body).events;
    attempts.push(batch.map(x=>x.key));
    return {ok:true,json:async()=>({results:batch.map(e=>{
      const status=committed.has(e.key)?'duplicate':'applied';
      committed.add(e.key);
      return {key:e.key,status};
    })})};
  };
  const sync=await import('../../src/lib/sync.js?ack-write');
  await sync.enqueue('message.append',{content:'fixture'},'message');
  await sync.enqueue('orchestrator.snapshot',{state:{run:'paused'}},'snapshot');
  failWrite=true;
  await sync.flush();
  assert.equal(c._session.syncStatus.state,'error');
  assert.equal(c._session.syncStatus.error,'outbox-storage-unavailable');
  assert.deepEqual(c._local.syncOutbox.map(e=>e.key),['message','snapshot']);
  assert.equal(committed.size,2);
  failWrite=false;
  await sync.flush();
  assert.deepEqual(attempts,[['message','snapshot'],['message','snapshot']]);
  assert.equal(committed.size,2);
  assert.equal(c._local.syncOutbox.length,0);
  assert.equal(c._session.syncStatus.state,'synced');
  assert.equal(c._session.syncStatus.error,null);
  assert.equal(c._local.syncQueueFault,undefined);
});

test('temporary outbox read failure is surfaced and recoverable',async()=>{
  const c=mkChrome();globalThis.chrome=c;
  c._local.backendToken='fixture-token'.repeat(4);
  const sync=await import('../../src/lib/sync.js?ack-read');
  await sync.enqueue('message.append',{},'retained');
  const get=c.storage.local.get.bind(c.storage.local);
  let fail=true;
  c.storage.local.get=async k=>{
    if(fail&&k==='syncOutbox')throw Error('fixture read failure');
    return get(k);
  };
  globalThis.fetch=async(url,init)=>({ok:true,json:async()=>({results:JSON.parse(init.body).events.map(e=>({key:e.key,status:'applied'}))})});
  await sync.flush();
  assert.equal(c._session.syncStatus.error,'outbox-storage-unavailable');
  assert.equal(c._local.syncOutbox[0].key,'retained');
  fail=false;
  await sync.flush();
  assert.equal(c._local.syncOutbox.length,0);
  assert.equal(c._session.syncStatus.error,null);
});

test('mutable snapshot A → B → A has distinct receipt identities; unchanged state stays deduplicated across reload',async()=>{
 const c=mkChrome();globalThis.chrome=c;
 c._local.backendToken='fixture-token'.repeat(4);
 const receipts=new Set(),applied=[];
 globalThis.fetch=async(url,init)=>({ok:true,json:async()=>({results:JSON.parse(init.body).events.map(e=>{
   const status=receipts.has(e.key)?'duplicate':'applied';
   if(status==='applied'){receipts.add(e.key);applied.push(e.payload.value.theme);}
   return {key:e.key,status};
 })})});
 const sync=await import('../../src/lib/sync.js?snapshot-transition');
 const set=(s,theme)=>s.enqueueSnapshot('settings.upsert',{key:'extension',value:{theme}},'settings:extension');
 await set(sync,'dark');await set(sync,'dark');await sync.flush();
 await set(sync,'light');await sync.flush();
 await set(sync,'dark');await sync.flush();
 const restored=await import('../../src/lib/sync.js?snapshot-transition-restored');
 await set(restored,'dark');await restored.flush();
 assert.deepEqual(applied,['dark','light','dark']);
 assert.equal(receipts.size,3);
 assert.equal(Object.keys(c._local.syncSnapshotKeys).length,1);
 assert.equal(c._local.syncOutbox.length,0);
});
test('rejected snapshot write cannot advance the persisted fingerprint',async()=>{
 const c=mkChrome();globalThis.chrome=c;
 const sync=await import('../../src/lib/sync.js?snapshot-write');
 const set=c.storage.local.set.bind(c.storage.local);
 const snapshot=theme=>sync.enqueueSnapshot('settings.upsert',{key:'extension',value:{theme}},'settings:extension');
 assert.equal(await snapshot('dark'),true);
 const before=c._local.syncSnapshotKeys['settings:extension'];
 let fail=true;
 c.storage.local.set=async v=>{if(fail&&Object.hasOwn(v,'syncOutbox'))throw Error('fixture failure');return set(v);};
 assert.equal(await snapshot('light'),false);
 assert.equal(c._local.syncSnapshotKeys['settings:extension'],before);
 fail=false;
 assert.equal(await snapshot('light'),true);
 assert.notEqual(c._local.syncSnapshotKeys['settings:extension'],before);
 assert.equal(c._local.syncOutbox.length,2);
 assert.notEqual(c._local.syncOutbox[0].key,c._local.syncOutbox[1].key);
});

test('large reply cache removes only receipt-confirmed redundant completed copies',async()=>{
  globalThis.chrome=mkChrome();
  chrome._local.backendToken='test-token';
  const sync=await import('../../src/lib/sync.js?large-replies');
  const tasks={};chrome._local['orchestrator.v2']={tasks};
  let online=false;const batches=[];
  globalThis.fetch=async(url,init)=>{
    if(!online)throw Error('offline');
    const events=JSON.parse(init.body).events;batches.push(new TextEncoder().encode(init.body).length);
    return {ok:true,json:async()=>({results:events.map(e=>({key:e.key,status:'applied'}))})};
  };
  for(let i=0;i<50;i++){
    const agentId='agent'+(i%5),unitId='unit'+i,turnKey='turn'+i,conversationId='c'+agentId;
    tasks[unitId]={status:i===0?'awaiting-response':'completed'};
    const entry={agentId,unitId,turnKey,conversationId,text:'x'.repeat(95000),truncated:false};
    await sync.cacheCapturedReply(agentId,entry);
    assert.equal(await sync.enqueue('agent.reply',{...entry,content:entry.text,text:undefined},'reply:'+conversationId+':'+turnKey),true);
  }
  const count=()=>Object.values(chrome._local.agentReplies).flat().length;
  await sync.flush();assert.equal(count(),50);assert.equal(chrome._local.syncOutbox.length,50);
  online=true;await sync.flush();
  assert.equal(chrome._local.syncOutbox.length,0);assert.equal(count(),11);
  assert.ok(Object.values(chrome._local.agentReplies).flat().some(r=>r.unitId==='unit0'));
  assert.ok(batches.length>1 && batches.every(n=>n<=4*1024*1024));
});

test('receipt cache budget is global and never evicts unconfirmed or unresolved turns',async()=>{
  const {trimCapturedReplyCache}=await import('../../src/lib/sync.js?cache-budget');
  const cache={},tasks={};
  for(let i=0;i<30;i++){
    const unitId='u'+i;tasks[unitId]={status:i===0?'awaiting-response':'completed'};
    cache['a'+i]=[{unitId,text:'x'.repeat(95000),synced:i!==1,at:i}];
  }
  const rows=Object.values(trimCapturedReplyCache(cache,tasks)).flat();
  assert.ok(rows.some(r=>r.unitId==='u0'));assert.ok(rows.some(r=>r.unitId==='u1'));
  assert.ok(rows.some(r=>r.unitId==='u29'));
  const disposable=rows.filter(r=>r.synced&&tasks[r.unitId].status==='completed');
  assert.ok(disposable.length<=11);
  assert.ok(new TextEncoder().encode(JSON.stringify(disposable)).length<=1024*1024);
});
test('a captured turn cannot be overwritten with different content or assignment',async()=>{
  globalThis.chrome=mkChrome();
  const sync=await import('../../src/lib/sync.js?turn-conflict');
  const original={agentId:'a',unitId:'u',conversationId:'c',turnKey:'k',text:'original'};
  await sync.cacheCapturedReply('a',original);
  await sync.cacheCapturedReply('a',original);
  await assert.rejects(sync.cacheCapturedReply('a',{...original,text:'different'}),/reply-turn-conflict/);
  await assert.rejects(sync.cacheCapturedReply('a',{...original,unitId:'other'}),/reply-turn-conflict/);
  assert.equal(chrome._local.agentReplies.a.length,1);
  assert.equal(chrome._local.agentReplies.a[0].text,'original');
});
