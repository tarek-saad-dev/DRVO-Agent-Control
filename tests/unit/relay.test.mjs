import test from 'node:test';
import assert from 'node:assert/strict';
import {createRelay} from '../../src/lib/relay.js';
const supervisor={id:'s',conversationId:'supervisor',targetId:'mock'},worker={id:'w',conversationId:'worker',targetId:'mock'};
function fixture(saved=null){
  let state=saved;const sent=[],stored=[],samples={},timers=new Map(),replies={};let seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},agent:async id=>id==='s'?supervisor:worker,
    check:async()=>null,gate:async()=>({}),sample:async id=>samples[id]||{status:'READY'},send:async(id,text)=>{sent.push([id,text]);return{status:'verified',detail:{generatingIndicator:true,submittedUserTurnId:'user-'+sent.length}};},
    capture:async (id,afterUserTurnId)=>replies[id]?{afterUserTurnId,...replies[id]}:null,storeReply:async(id,r)=>{stored.push([id,r]);},seenReply:async()=>false,cancelSend:()=>{},
    settleMs:4000,roundLimit:50,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const flush=async()=>{await relay.kick();await new Promise(resolve=>setImmediate(resolve));};
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await flush();};
  return {relay,sent,stored,replies,samples,flush,fire,state:()=>state,timers};
}
test('relays exact multiline reply both ways and stops on supervisor completion',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  assert.equal(f.sent[0][0],'s');
  const order='Implement:\n  const x = 1;\n\n  return x;';
  f.replies.s={text:order,turnKey:'s1'};await f.fire();
  assert.deepEqual(f.sent[1],['w',order]);assert.equal(f.stored[0][1].text,order);
  const result='Done:\n```js\n  return x;\n```';
  f.replies.w={text:result,turnKey:'w1'};await f.fire();
  assert.deepEqual(f.sent[2],['s',result]);assert.equal(f.state().rounds,1);
  f.replies.s={text:'DRVO_DONE',turnKey:'s2'};await f.fire();
  assert.equal(f.relay.snapshot().status,'completed');assert.equal(f.sent.length,3);
});
test('live browser workers can mix ChatGPT and Freebuff; mock stays incompatible',async()=>{
  const supervisor={id:'s',conversationId:'s',targetId:'chatgpt',url:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001'};
  const worker={id:'w',conversationId:'w',targetId:'freebuff',url:'https://freebuff.com/?thread=fb-thread-1'};
  let state=null,seq=0;const timers=new Map();
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>id==='s'?supervisor:worker,check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async()=>({status:'verified',detail:{generatingIndicator:true,submittedUserTurnId:'u1'}}),
    capture:async()=>null,storeReply:async()=>{},seenReply:async()=>false,cancelSend:()=>{},settleMs:4000,
    schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  await relay.start(supervisor,[worker]);await relay.kick();
  assert.equal(relay.snapshot().status,'running');
  await assert.rejects(()=>relay.addWorkers([{id:'m',conversationId:'m',targetId:'mock',url:'mock:m'}]),/distinct compatible/);
  await relay.stop();
});

test('a repeated reply turn is never forwarded twice and does not stop the loop',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={text:'order',turnKey:'s1'};await f.fire();
  f.replies.w={text:'result',turnKey:'w1'};await f.fire();
  f.replies.s={text:'order',turnKey:'s1'};await f.fire();
  assert.equal(f.state().status,'running');assert.equal(f.state().reason,null);
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.equal(f.sent.length,3);assert.equal(f.stored.length,2);
  await f.relay.supervisorMessage('next task');await f.relay.kick();
  f.replies.s={text:'DRVO_DONE',turnKey:'s2'};await f.fire();
  assert.equal(f.state().status,'completed');assert.equal(f.sent.length,4);
});
test('restart during an ambiguous send never replays it',async()=>{
  const f=fixture({status:'running',phase:'sending',supervisor,worker,next:'s',pending:'old'});
  await f.relay.ready();await f.flush();
  assert.equal(f.relay.snapshot().status,'stopped');assert.equal(f.sent.length,0);
});
test('truncated reply is stored but never forwarded',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={text:'truncated',turnKey:'s1',truncated:true};await f.fire();
  assert.equal(f.stored.length,1);assert.equal(f.sent.length,1);assert.equal(f.state().status,'stopped');
});
test('no reply is captured while generation is in progress',async()=>{
  const f=fixture();f.samples.s={status:'NOT_READY',reason:'response-in-progress'};
  await f.relay.start(supervisor,worker);await f.flush();
  assert.equal(f.sent.length,0);assert.equal(f.stored.length,0);
  f.samples.s={status:'READY'};await f.relay.onSample('s',f.samples.s);await f.flush();
  f.samples.s={status:'NOT_READY',reason:'response-in-progress'};await f.relay.onSample('s',f.samples.s);
  await f.fire();assert.equal(f.stored.length,0);assert.equal(f.sent.length,1);
});

test('a stale reply associated with a different user turn is never saved or forwarded',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={text:'stale',turnKey:'old-reply',afterUserTurnId:'old-user'};await f.fire();
  assert.equal(f.stored.length,0);assert.equal(f.sent.length,1);
  assert.equal(f.state().reason,'completed-reply-unavailable');
});

test('temporary missing reply waits for a real sample, then forwards once without resending',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={code:'no-replies-found'};
  // Drain the scheduled capture without issuing a separate explicit kick.
  for(const [id,fn] of [...f.timers]){f.timers.delete(id);fn();}
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.state().status,'running');assert.equal(f.state().phase,'waiting-response');
  assert.equal(f.state().reason,'no-replies-found');assert.equal(f.sent.length,1);
  assert.equal(f.stored.length,0);assert.equal(f.timers.size,0);
  f.replies.s={text:'new reply',turnKey:'s1'};
  await f.relay.onSample('s',{status:'READY'});await f.fire();
  assert.deepEqual(f.sent[1],['w','new reply']);assert.equal(f.stored.length,1);
  assert.equal(f.state().reason,null);await f.relay.stop();
});
test('explicit superseded user turn stops with the actual reason',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={code:'reply-user-turn-mismatch'};await f.fire();
  assert.equal(f.state().reason,'reply-user-turn-mismatch');assert.equal(f.sent.length,1);
  assert.equal(f.stored.length,0);
});

test('monitor callbacks from own fresh samples do not create a rate-limit polling loop',async()=>{
  let relay, reads=0, waits=0;
  relay=createRelay({load:async()=>null,save:async()=>{},agent:async id=>id==='s'?supervisor:worker,
    check:async()=>null,gate:async()=>({reason:'live-rate-limited',waitMs:30000}),
    sample:async id=>{reads++;void relay.onSample(id,{status:'READY'});return{status:'READY'};},
    send:async()=>{assert.fail('rate limited');},capture:async()=>null,storeReply:async()=>{},seenReply:async()=>false,
    cancelSend:()=>{},settleMs:4000,roundLimit:50,schedule:()=>++waits,unschedule:()=>{}});
  await relay.start(supervisor,worker);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);assert.equal(waits,1);
  await relay.onSample('s',{status:'READY'});
  assert.equal(reads,1);assert.equal(waits,1);
  await relay.stop();
});

test('three workers: independent queues, parallel dispatch, idle worker, reports and reassignment',async()=>{
  const workers=['a','b','c'].map(id=>({id,conversationId:id,targetId:'mock',url:'mock:'+id}));
  const peers=[supervisor,...workers],sent=[],stored=[],replies={},timers=new Map(),samples={};let state,seq=0;
  let releaseA;const holdA=new Promise(resolve=>{releaseA=resolve;});
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>peers.find(p=>p.id===id),check:async()=>null,gate:async()=>({}),
    sample:async id=>samples[id]||{status:'READY'},send:async(id,text)=>{
      sent.push([id,text]);const turn='user-'+sent.length;
      if(id==='a'&&text==='first A')await holdA;
      return {status:'verified',detail:{submittedUserTurnId:turn,generatingIndicator:true}};
    },capture:async(id,afterUserTurnId)=>({afterUserTurnId,...replies[id]}),
    storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  await relay.start(supervisor,workers);await relay.kick();
  replies.s={turnKey:'s1',text:JSON.stringify([{workerId:'a',text:'first A'},{workerId:'b',text:'first B'},{workerId:'a',text:'second A'}])};
  for(const [id,fn] of [...timers]){timers.delete(id);fn();}
  await tick();await tick();
  assert.deepEqual(sent.slice(1),[['a','first A'],['b','first B']]);
  assert.equal(state.workers.find(x=>x.id==='c').phase,'idle');
  replies.b={turnKey:'b1',text:'B finished'};
  for(const [id,fn] of [...timers]){timers.delete(id);fn();}
  await tick();await tick();
  assert.ok(sent.some(([id,text])=>id==='s'&&text==='Worker b:\nB finished'));
  releaseA();await relay.kick();
  replies.a={turnKey:'a1',text:'A finished'};replies.s={turnKey:'s2',text:JSON.stringify([{workerId:'c',text:'first C'}])};
  await fire();
  assert.ok(sent.some(([id,text])=>id==='a'&&text==='second A'));
  assert.ok(sent.some(([id,text])=>id==='c'&&text==='first C'));
  assert.equal(stored.filter(([id,r])=>id==='b'&&r.turnKey==='b1').length,1);
  await relay.stop();
});
test('multi-worker recovery isolates uncertain sends and retains queued messages',async()=>{
  const peers=['s','a','b','c'].map(id=>({id,conversationId:id,targetId:'mock',phase:'idle',queue:[],reason:null}));
  peers[1].phase='sending';peers[1].queue=[{text:'uncertain'}];
  peers[2].phase='waiting-send';peers[2].queue=[{text:'safe'}];
  let state={status:'running',supervisor:peers[0],workers:peers.slice(1),sends:0,rounds:0};
  const sent=[];
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},agent:async id=>peers.find(p=>p.id===id),
    check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u',generatingIndicator:false}};},
    capture:async()=>null,storeReply:async()=>{},seenReply:async()=>false,cancelSend:()=>{},settleMs:1});
  await relay.ready();await relay.kick();
  assert.deepEqual(sent,[['b','safe']]);
  assert.equal(state.workers[0].phase,'blocked');assert.equal(state.workers[0].queue[0].text,'uncertain');
  assert.equal(state.workers[1].phase,'waiting-response');await relay.stop();
});

test('staged reply survives restart and queued worker reports drain in order despite premature completion',async()=>{
  const peers=['s','a','b','c'].map(id=>({id,conversationId:id,targetId:'mock',phase:'idle',queue:[],reason:null,generationSeen:false}));
  const [s,a,b,c]=peers;
  s.phase='waiting-send';s.queue=[{text:'Worker a:\nA result',fromAgentId:'a'}];
  b.phase='storing';b.captured={text:'B result',turnKey:'b1',agentId:'b',conversationId:'b',fromAgentId:'s',at:1};
  let state={status:'running',supervisor:s,workers:[a,b,c],sends:0,rounds:0};
  const sent=[],stored=[],timers=new Map();let seq=0,supervisorReady=false,reply=null;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},agent:async id=>peers.find(p=>p.id===id),
    check:async()=>null,gate:async()=>({}),sample:async id=>id==='s'&&!supervisorReady?{status:'NOT_READY',reason:'response-in-progress'}:{status:'READY'},
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>({afterUserTurnId,...reply}),storeReply:async(id,r)=>stored.push([id,r.turnKey]),
    seenReply:async(peer,turn)=>peer.id==='b'&&turn==='b1',cancelSend:()=>{},settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  await relay.ready();await relay.kick();
  assert.equal(sent.length,0);
  assert.deepEqual(state.supervisor.queue.map(x=>x.text),['Worker a:\nA result','Worker b:\nB result']);
  assert.deepEqual(stored,[['b','b1']]);
  supervisorReady=true;await relay.onSample('s',{status:'READY'});await relay.kick();
  assert.deepEqual(sent,[['s','Worker a:\nA result']]);
  reply={turnKey:'s1',text:'DRVO_DONE'};await fire();
  assert.deepEqual(sent,[['s','Worker a:\nA result'],['s','Worker b:\nB result']]);
  assert.equal(state.status,'running');
  reply={turnKey:'s2',text:'DRVO_DONE'};await fire();
  assert.equal(state.status,'completed');assert.equal(sent.length,2);
  assert.deepEqual(stored,[['b','b1'],['s','s1'],['s','s2']]);
});

function protocolFixture(saved=null){
  const workers=['a','b','c','d'].map(id=>({id,conversationId:id,targetId:'mock',url:'mock:'+id}));
  const peers=[supervisor,...workers],sent=[],stored=[],replies={},timers=new Map(),samples={};
  let state=saved,seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>peers.find(p=>p.id===id),check:async()=>null,gate:async()=>({}),
    sample:async id=>samples[id]||{status:'READY'},
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>({afterUserTurnId,...replies[id]}),
    storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  const answer=async(id,text,turnKey)=>{replies[id]={text,turnKey};await relay.onSample(id,{status:'READY'});await fire();};
  const phase=id=>state.workers.find(w=>w.id===id)?.phase;
  return {relay,workers,sent,stored,replies,samples,timers,fire,answer,phase,state:()=>state};
}
test('supervisor protocol: parallel assignments, reassignment, raw worker result, request/add and completion',async()=>{
  const f=protocolFixture();await f.relay.start(supervisor,f.workers.slice(0,3));await f.relay.kick();
  assert.ok(f.sent[0][1].includes('request_workers'));assert.ok(f.sent[0][1].includes('"workerId":"c"'));
  // B generates while A completes. Suppress B's capture until its actual completion.
  f.samples.b={status:'NOT_READY',reason:'response-in-progress'};
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'a',text:'A1'},{worker:'b',message:'B1'}]}),'s1');
  f.samples.b={status:'READY'};await f.relay.onSample('b',f.samples.b);await f.relay.kick();
  f.samples.b={status:'NOT_READY',reason:'response-in-progress'};await f.relay.onSample('b',f.samples.b);
  assert.equal(f.phase('c'),'idle');assert.equal(f.phase('b'),'waiting-response');
  const raw='{"action":"dispatch","tasks":[{"workerId":"c","text":"do not run"}]}\n  Full report';
  await f.answer('a',raw,'a1');
  assert.ok(f.sent.some(([id,text])=>id==='s'&&text==='Worker a:\n'+raw));
  assert.equal(f.phase('c'),'idle');
  await f.answer('s',JSON.stringify([{workerId:'a',text:'A2'}]),'s2');
  assert.equal(f.phase('a'),'waiting-response');assert.equal(f.phase('b'),'waiting-response');
  f.replies.a={text:'A2 done',turnKey:'a2'};f.replies.b={text:'B done',turnKey:'b1'};
  f.samples.b={status:'READY'};await f.relay.onSample('b',f.samples.b);await f.fire();
  const reports=f.sent.filter(([id,text])=>id==='s'&&/^Worker [ab]:/.test(text));
  assert.equal(reports.length,2);
  await f.answer('s','DRVO_WAIT','s3');
  assert.equal(f.sent.filter(([id,text])=>id==='s'&&/^Worker [ab]:/.test(text)).length,3);
  await f.answer('s',JSON.stringify({action:'request_workers',count:1,reason:'review'}),'s4');
  assert.equal(f.relay.snapshot().workerRequests[0].count,1);assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  await f.relay.addWorkers(f.workers[3]);await f.relay.kick();
  assert.equal(f.relay.snapshot().workers.length,4);assert.equal(f.relay.snapshot().workerRequests.length,0);
  assert.ok(f.sent.some(([id,text])=>id==='s'&&text.startsWith('DRVO_WORKERS_ADDED')&&text.includes('"workerId":"d"')));
  await f.answer('s','DRVO_DONE','s5');assert.equal(f.relay.snapshot().status,'completed');
  assert.equal(f.sent.filter(([id,text])=>id==='a'&&text==='A2').length,1);
});
test('supervisor JSON command surrounded by rendered code-block labels still dispatches',async()=>{
  const f=protocolFixture();await f.relay.start(supervisor,f.workers.slice(0,3));await f.relay.kick();
  const packet=JSON.stringify({action:'dispatch',tasks:[{workerId:'a',text:'A from code block'}]});
  await f.answer('s','JSON\nTree\nCode\n\n'+packet+'\n\nCopy code', 's1');
  assert.deepEqual(f.sent.at(-1),['a','A from code block']);
  assert.equal(f.relay.snapshot().status,'running');
  assert.equal(f.sent.filter(([id])=>id==='s'&&String(f.sent).includes('DRVO_PROTOCOL_ERROR')).length,0);
  await f.answer('s','Just talking to the operator, no command here.','s2');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  await f.relay.stop();
});
test('invalid protocol commands are recoverable, status and owner message use the supervisor queue',async()=>{
  const f=protocolFixture();await f.relay.start(supervisor,f.workers.slice(0,3));await f.relay.kick();
  await f.answer('s','{"action":"dispatch","tasks":[{"workerId":"missing","text":"no"}]}','s1');
  assert.equal(f.relay.snapshot().status,'running');
  assert.ok(f.sent.at(-1)[1].startsWith('DRVO_PROTOCOL_ERROR invalid-worker-assignment'));
  assert.equal(f.sent.filter(([id])=>id!=='s').length,0);
  await f.answer('s','{"action":"status"}','s2');
  assert.ok(f.sent.at(-1)[1].startsWith('DRVO_STATUS '));
  await f.answer('s','{"action":"wait"}','s3');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.equal(f.timers.size,0);
  f.samples.s={status:'NOT_READY',reason:'draft-present'};
  await f.relay.supervisorMessage('Owner: inspect only');await f.relay.kick();
  assert.equal(f.relay.snapshot().supervisor.phase,'waiting-send');
  f.samples.s={status:'READY'};await f.relay.onSample('s',f.samples.s);await f.relay.kick();
  assert.deepEqual(f.sent.at(-1),['s','Owner: inspect only']);
  await f.answer('s','DRVO_DONE','s4');assert.equal(f.relay.snapshot().status,'completed');
});
test('restore a verified interrupted capture without sending the instruction again',async()=>{
  const lane=peer=>({...peer,phase:'idle',queue:[],reason:null,generationSeen:false});
  const s=lane(supervisor),a=lane({id:'a',conversationId:'a',targetId:'mock',url:'mock:a'});
  a.phase='capturing';a.generationSeen=true;a.submittedUserTurnId='verified-a';a.inFlight={fromAgentId:'s'};
  const f=protocolFixture({status:'running',supervisor:s,workers:[a],protocolMode:true,workerRequests:[],sends:1,rounds:0});
  f.replies.a={text:'Recovered full result',turnKey:'a1'};
  await f.relay.ready();await f.relay.kick();await f.fire();
  assert.deepEqual(f.sent,[['s','Worker a:\nRecovered full result']]);
  assert.equal(f.stored.filter(([id])=>id==='a').length,1);
  await f.relay.stop();
});

test('interrupted sending resumes only from an exact verified receipt, never resends the task',async()=>{
  const worker={id:'a',conversationId:'a',targetId:'mock',url:'mock:a'};
  const lane=p=>({...p,phase:'idle',queue:[],reason:null,generationSeen:false});
  let state={status:'running',supervisor:lane(supervisor),workers:[{...lane(worker),phase:'sending',attemptId:'attempt-1',queue:[{text:'original task',fromAgentId:'s'}]}],sends:0,rounds:0,protocolMode:true};
  const sent=[],timers=new Map(),lookups=[];let seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},agent:async id=>id==='s'?supervisor:worker,
    check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'new-s',generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>({afterUserTurnId,text:'Complete result',turnKey:'a1'}),
    storeReply:async()=>{},seenReply:async()=>false,cancelSend:()=>{},settleMs:1,
    recoverVerified:async(p,attempt)=>{lookups.push([p.id,attempt]);return {submittedUserTurnId:'verified-a',generatingIndicator:true};},
    schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  await relay.ready();await relay.kick();
  assert.deepEqual(lookups,[['a','attempt-1']]);assert.equal(state.workers[0].phase,'waiting-response');
  for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();
  assert.deepEqual(sent,[['s','Worker a:\nComplete result']]);
  await relay.stop();
});

function runtimeFixture(saved=null,opts={}){
  const workers=['a','b','c','d'].map(id=>({id,conversationId:id,targetId:'mock',url:'mock:'+id,connection:'connected'}));
  const sup={...supervisor,connection:'connected'},peers=[sup,...workers],sent=[],stored=[],replies={},timers=new Map(),samples={},reconnected=[],captured=[];
  let state=saved,seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>peers.find(p=>p.id===id),check:async()=>null,gate:async()=>({}),
    sample:async id=>samples[id]||{status:'READY'},
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>{captured.push([id,afterUserTurnId]);return {afterUserTurnId,...replies[id]};},
    storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    reconnect:async(p,active)=>{if(!active())return false;reconnected.push(p.id);peers.find(a=>a.id===p.id).connection='connected';return true;},
    settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id),...opts});
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  const answer=async(id,text,turnKey)=>{replies[id]={text,turnKey};await relay.onSample(id,samples[id]||{status:'READY'});await fire();};
  return {relay,workers,sup,sent,stored,replies,samples,timers,reconnected,captured,fire,answer,state:()=>state};
}
test('manual Supervisor turn while idle is anchored and dispatched only once',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,3));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'u1'};
  await f.answer('s','DRVO_WAIT','s1');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  f.samples.s={status:'NOT_READY',reason:'response-in-progress',latestUserTurnId:'manual-2'};
  await f.relay.onSample('s',f.samples.s);
  assert.equal(f.relay.snapshot().supervisor.phase,'waiting-response');
  f.samples.s={status:'READY',latestUserTurnId:'manual-2'};
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'a',text:'Owner task'}]}),'s2');
  assert.deepEqual(f.sent.slice(1),[['a','Owner task']]);
  assert.deepEqual(f.captured.filter(([id])=>id==='s'),[['s','u1'],['s','manual-2']]);
  await f.relay.onSample('s',f.samples.s);await f.relay.kick();
  assert.equal(f.sent.length,2);assert.equal(f.stored.filter(([id,r])=>id==='s'&&r.turnKey==='s2').length,1);
  await f.relay.stop();
});
test('manual turn supersedes a verified Supervisor anchor without discarding a queued report',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,3));await f.relay.kick();
  await f.relay.supervisorMessage('queued report');await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'manual-fast'};
  await f.answer('s','DRVO_WAIT','manual-reply');
  assert.deepEqual(f.captured[0],['s','manual-fast']);
  assert.deepEqual(f.sent[1],['s','queued report']);
  assert.equal(f.sent.filter(([id,text])=>id==='s'&&text==='queued report').length,1);
  await f.relay.stop();
});
test('closed worker tab reconnects without replay and other workers keep their lanes',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,3));await f.relay.kick();
  await f.answer('s',JSON.stringify([{workerId:'a',text:'A1'},{workerId:'b',text:'B1'}]),'s1');
  f.workers[0].connection='tab-closed';await f.relay.onAgentChanged('a');await f.relay.kick();
  assert.deepEqual(f.reconnected,['a']);
  assert.equal(f.relay.snapshot().workers.find(w=>w.id==='b').phase,'waiting-response');
  assert.equal(f.sent.filter(([id])=>id==='a').length,1);
  f.replies.a={text:'A recovered',turnKey:'a1'};f.replies.b={text:'B complete',turnKey:'b1'};
  await f.fire();
  assert.equal(f.stored.filter(([id])=>id==='a').length,1);
  assert.equal(f.stored.filter(([id])=>id==='b').length,1);
  await f.relay.stop();
});
test('restart resumes verified reply completed offline without requiring a fresh generation indicator',async()=>{
  const lane=p=>({...p,phase:'idle',queue:[],reason:null,generationSeen:false});
  const a={id:'a',conversationId:'a',targetId:'mock',url:'mock:a'};
  const f=runtimeFixture({status:'running',supervisor:lane(supervisor),workers:[{...lane(a),phase:'waiting-response',submittedUserTurnId:'old-a',inFlight:{fromAgentId:'s'}}],sends:1,rounds:0,protocolMode:true});
  f.replies.a={text:'Completed while offline',turnKey:'a1'};f.workers[0].connection='tab-closed';
  await f.relay.ready();await f.relay.kick();await f.fire();
  assert.deepEqual(f.reconnected,['a']);assert.deepEqual(f.sent,[['s','Worker a:\nCompleted while offline']]);
  await f.relay.stop();
});
test('an uncertain live send uses only an exact verified receipt and never retries',async()=>{
  const sends=[],lookups=[];
  const f=runtimeFixture(null,{newAttemptId:()=> 'attempt-x',send:async(id,text)=>{sends.push([id,text]);return {status:'unknown',code:'unknown-outcome'};},
    recoverVerified:async(p,attempt)=>{lookups.push([p.id,attempt]);return {submittedUserTurnId:'verified-1',generatingIndicator:true};}});
  await f.relay.start(f.sup,f.workers.slice(0,3));await f.relay.kick();
  assert.deepEqual(lookups,[['s','attempt-x']]);assert.equal(sends.length,1);
  assert.equal(f.relay.snapshot().supervisor.phase,'waiting-response');
  await f.relay.stop();
});
test('oversize worker reply is explicitly reported without forwarding a partial result or blocking other workers',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,3));await f.relay.kick();
  await f.answer('s',JSON.stringify([{workerId:'a',text:'A1'},{workerId:'b',text:'B1'}]),'s1');
  f.replies.a={text:'partial',truncated:true,originalChars:150001,turnKey:'a1'};
  f.replies.b={text:'B complete',turnKey:'b1'};
  await f.fire();
  assert.equal(f.relay.snapshot().status,'running');
  assert.equal(f.relay.snapshot().workers.find(w=>w.id==='a').phase,'blocked');
  await f.answer('s','DRVO_WAIT','s2');
  const reports=f.sent.filter(([id])=>id==='s').slice(1);
  assert.equal(reports.length,2);
  assert.ok(reports.some(([id,text])=>text.startsWith('DRVO_WORKER_ERROR a:')&&text.includes('150001')));
  assert.ok(reports.some(([id,text])=>text==='Worker b:\nB complete'));
  assert.ok(!reports.some(([id,text])=>text.includes('partial')));
  assert.equal(f.stored.filter(([id])=>id==='b').length,1);
  await f.relay.stop();
});

function opencodeFixture(saved=null,opts={}){
  const sup={id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s',phase:'idle',queue:[],reason:null};
  const oc={type:'opencode',targetId:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1',model:'opencode/deepseek-v4.1-flash-free'};
  const sent=[],stored=[],starts=[],awaits=[],cancels=[],recovers=[],replies={},samples={},timers=new Map();
  let state=saved,seq=0,awaitImpl=opts.awaitImpl;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>id===sup.id?sup:null,check:async()=>null,gate:async()=>({}),
    sample:async()=>samples.s||{status:'READY'},
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>({afterUserTurnId,...replies[id]}),
    storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    newAttemptId:()=>opts.attemptId?opts.attemptId():(seq++===0?'attempt-supervisor':'attempt-opencode-'+seq),
    opencodeStart:async(peer,prompt,attemptId)=>{starts.push([peer.id,prompt,attemptId,peer.lastJob?.sessionId||peer.sessionId||null]);return {status:'accepted',jobId:attemptId};},
    opencodeAwait:async(peer,jobId)=>{
      awaits.push([peer.id,jobId]);
      if(awaitImpl)return awaitImpl(peer,jobId);
      return {id:jobId,status:'completed',reply:'OpenCode result\nline2',sessionId:'ses_oc',tokens:{input:12,output:5,reasoning:2,cache:{read:3,write:0},total:19},cost:0.012,model:peer.model};
    },
    opencodeCancel:async(peer)=>{cancels.push({id:peer.id,jobId:peer.jobId||null,attemptId:peer.attemptId||null});return {status:'cancelled'};},
    opencodeRecover:async(peer,attemptId)=>{recovers.push([peer.id,attemptId]);return opts.recover?opts.recover(peer,attemptId):null;},
    settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  const answer=async(id,text,turnKey)=>{replies[id]={text,turnKey};await relay.onSample(id,samples[id]||{status:'READY'});await fire();};
  return {relay,sup,oc,sent,stored,starts,awaits,cancels,recovers,replies,samples,timers,fire,answer,state:()=>state};
}

test('ChatGPT Supervisor dispatches to a native OpenCode worker and relays one complete reply',async()=>{
  const f=opencodeFixture();await f.relay.start(f.sup,[f.oc]);await f.relay.kick();
  assert.deepEqual(f.sent.map(([id])=>id),['s']);
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Run native job'}]}),'s1');
  assert.equal(f.starts.length,1);assert.deepEqual(f.starts[0].slice(0,2),['oc1','Run native job']);
  const jobId=f.starts[0][2];
  assert.deepEqual(f.awaits,[['oc1',jobId]]);
  assert.deepEqual(f.sent[1],['s','Worker oc1:\nOpenCode result\nline2']);
  const ocStored=f.stored.filter(([id])=>id==='oc1');
  assert.equal(ocStored.length,1);
  const saved=ocStored[0][1];
  assert.equal(saved.text,'OpenCode result\nline2');assert.equal(saved.openCode,true);assert.equal(saved.jobId,jobId);
  assert.equal(saved.sessionId,'ses_oc');assert.equal(saved.tokens.total,19);assert.equal(saved.cost,0.012);
  assert.equal(saved.agentId,'oc1');assert.equal(saved.conversationId,'opencode:oc1');
  const snap=f.relay.snapshot();
  assert.equal(snap.status,'running');assert.equal(snap.workers[0].phase,'idle');
  assert.equal(snap.workers[0].lastTurn,'opencode:'+jobId);
  assert.equal(snap.workers[0].lastJob.jobId,jobId);assert.equal(snap.workers[0].lastJob.sessionId,'ses_oc');
  assert.equal(snap.workers[0].lastJob.cost,0.012);assert.equal(snap.workers[0].lastJob.tokens.total,19);
  assert.equal(f.starts.length,1);
  await f.relay.stop();
});

test('OpenCode worker reuses its persisted session id for the next task assigned to that worker',async()=>{
  let turn=0;
  const f=opencodeFixture(null,{awaitImpl:async(peer,jobId)=>{
    turn++;
    return {id:jobId,status:'completed',reply:'Turn '+turn,sessionId:'ses_worker_session',
      tokens:{input:2,output:1,reasoning:0,cache:{read:0,write:0},total:3},cost:0.001*turn,model:peer.model};
  }});
  await f.relay.start(f.sup,[f.oc]);
  await f.relay.kick();
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'First native task'}]}),'s1');
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0][3],null);
  assert.equal(f.state().workers[0].lastJob.sessionId,'ses_worker_session');
  assert.equal(f.state().workers[0].sessionId,'ses_worker_session');
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Second native task'}]}),'s2');
  assert.equal(f.starts.length,2);
  assert.deepEqual(f.starts.map(x=>x[1]),['First native task','Second native task']);
  assert.equal(f.starts[1][3],'ses_worker_session');
  assert.equal(f.awaits.length,2);
  assert.ok(f.sent.some(([id,text])=>id==='s'&&text.includes('Worker oc1:\nTurn 1')));
  assert.ok(f.sent.some(([id,text])=>id==='s'&&text.includes('Worker oc1:\nTurn 2')));
  await f.relay.stop();
  const saved=f.state();
  assert.equal(saved.workers[0].sessionId,'ses_worker_session');
  assert.equal(saved.workers[0].lastJob.sessionId,'ses_worker_session');
});

test('persisted session id is still reused after a relay restart',async()=>{
  const idle=p=>({...p,phase:'idle',queue:[],reason:null,generationSeen:false,submittedUserTurnId:null,inFlight:null,lastTurn:null,captured:null});
  const supervisor=idle({id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s',lastUserTurnId:'u1'});
  supervisor.phase='waiting-response';supervisor.submittedUserTurnId='u1';supervisor.generationSeen=true;
  const oc=idle({type:'opencode',targetId:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1',
    model:'opencode/deepseek-v4.1-flash-free',sessionId:'ses_persisted',lastJob:{sessionId:'ses_persisted',jobId:'old-job'}});
  const f=opencodeFixture({status:'running',supervisor,workers:[oc],sends:1,rounds:0,workerRequests:[],protocolMode:true},{
    awaitImpl:async(peer,jobId)=>({id:jobId,status:'completed',reply:'Resumed session reply',sessionId:'ses_persisted',
      tokens:{input:2,output:1,reasoning:0,cache:{read:0,write:0},total:3},cost:0.001,model:peer.model}),
  });
  await f.relay.ready();
  await f.relay.kick();
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Task after restart'}]}),'s1');
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0][1],'Task after restart');
  assert.equal(f.starts[0][3],'ses_persisted');
  await f.relay.stop();
});

test('ChatGPT Supervisor runs OpenCode and Kilo workers together and reassigns after a Kilo rate limit',async()=>{
  const sup={id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s'};
  const oc={type:'opencode',targetId:'opencode',provider:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1',model:'opencode/deepseek-v4.1-flash-free'};
  const kilo={type:'kilo',targetId:'kilo',provider:'kilo',id:'kilo1',conversationId:'kilo:kilo1',url:'kilo://worker/kilo1',model:'kilo/upstage/solar-mini-4-5-free'};
  const sent=[],stored=[],started=[],awaited=[],cancelled=[],replies={},timers=new Map();
  let state=null,seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>id===sup.id?sup:null,check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,afterUserTurnId)=>({afterUserTurnId,...replies[id]}),storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    newAttemptId:()=>'id-'+(++seq),
    opencodeStart:async(peer,prompt,attemptId)=>{started.push([peer.id,prompt,attemptId,peer.model]);return {status:'accepted',jobId:attemptId};},
    opencodeAwait:async(peer,jobId)=>{awaited.push([peer.id,jobId]);return peer.id==='kilo1'
      ? {id:jobId,status:'failed',error:'kilo-rate-limited',reply:null,sessionId:'ses_kilo',model:peer.model}
      : {id:jobId,status:'completed',reply:'OpenCode reassigned result',sessionId:'ses_oc',tokens:{input:1,output:1,reasoning:0,cache:{read:0,write:0},total:2},cost:0,model:peer.model};},
    opencodeCancel:async peer=>{cancelled.push(peer.id);return {status:'cancelled'};},opencodeRecover:async()=>null,
    settleMs:1,schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  const fire=async()=>{for(const [id,fn] of [...timers]){timers.delete(id);fn();}await relay.kick();};
  const answer=async(text,turnKey)=>{replies.s={text,turnKey};await relay.onSample('s',{status:'READY'});await fire();};
  await relay.start(sup,[oc,kilo]);await relay.kick();
  assert.deepEqual(sent.map(([id])=>id),['s']);
  await answer(JSON.stringify({action:'dispatch',tasks:[{workerId:'kilo1',text:'Kilo task'},{workerId:'oc1',text:'OpenCode task'}]}),'s1');
  for(let i=0;i<80&&!sent.some(([id,text])=>id==='s'&&text.includes('OpenCode reassigned result'));i++)await new Promise(r=>setImmediate(r));
  assert.deepEqual(started.map(x=>x[0]).sort(),['kilo1','oc1']);
  assert.equal(started.find(x=>x[0]==='kilo1')[3],kilo.model);
  assert.equal(started.find(x=>x[0]==='oc1')[3],oc.model);
  assert.ok(sent.some(([id,text])=>id==='s'&&text.includes('Worker oc1:\nOpenCode reassigned result')),'OpenCode result reaches supervisor');
  assert.equal(state.workers.find(w=>w.id==='kilo1').phase,'blocked');
  assert.equal(state.workers.find(w=>w.id==='kilo1').reason,'kilo-rate-limited');
  assert.equal(stored.filter(([id])=>id==='kilo1').length,0,'Kilo rate-limit has no stored reply');
  await answer(JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Reassigned task'}]}),'s2');
  for(let i=0;i<80&&!started.some(x=>x[0]==='oc1'&&x[1]==='Reassigned task');i++)await new Promise(r=>setImmediate(r));
  assert.ok(started.some(x=>x[0]==='oc1'&&x[1]==='Reassigned task'),'task is reassigned to OpenCode');
  assert.equal(started.filter(x=>x[0]==='kilo1').length,1,'Kilo is never retried or switched');
  assert.equal(awaited.filter(x=>x[0]==='kilo1').length,1);
  assert.equal(cancelled.filter(id=>id==='kilo1').length,1);
  await relay.stop();
});

test('OpenCode rate-limit failure is reported explicitly and never retried or switched to another model',async()=>{
  const f=opencodeFixture(null,{awaitImpl:async(peer,jobId)=>({
    id:jobId,status:'failed',error:'opencode-rate-limited',reply:null,sessionId:'ses_rate_limited',model:peer.model,
  })});
  await f.relay.start(f.sup,[f.oc]);
  await f.relay.kick();
  await f.answer('s',JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Rate limited task'}]}),'s1');
  const snap=f.relay.snapshot();
  assert.equal(snap.status,'stopped');
  assert.equal(snap.reason,'opencode-rate-limited');
  assert.equal(f.starts.length,1);
  assert.equal(f.awaits.length,1);
  assert.equal(f.stored.filter(([id])=>id==='oc1').length,0);
  assert.ok(!f.sent.some(([,text])=>text.includes('OpenCode result')));
});

test('OpenCode worker cancellation is awaited and late replies are never forwarded',async()=>{
  const f=opencodeFixture();f.samples.s={status:'READY'};
  // The long-poll stays pending until stop cancels the backend job.
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const started=[];
  let timerSeq=0;
  const relay=createRelay({load:async()=>null,save:async()=>{},agent:async id=>id==='s'?f.sup:null,
    check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async(id,text)=>{started.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+started.length,generatingIndicator:true}};},
    capture:async(id,a)=>({afterUserTurnId:a,...f.replies[id]}),storeReply:async()=>{},seenReply:async()=>false,cancelSend:()=>{},
    newAttemptId:()=>'attempt-cancel',settleMs:1,
    opencodeStart:async(peer,prompt,attemptId)=>{f.starts.push([peer.id,prompt,attemptId]);return {status:'accepted',jobId:attemptId};},
    opencodeAwait:async(peer,jobId)=>{f.awaits.push([peer.id,jobId]);return pending;},
    opencodeCancel:async(peer)=>{f.cancels.push({id:peer.id,jobId:peer.jobId||null,attemptId:peer.attemptId||null});release({status:'cancelled'});return {status:'cancelled'};},
    opencodeRecover:async()=>null,schedule:fn=>{f.timers.set(++timerSeq,fn);return timerSeq;},unschedule:id=>f.timers.delete(id)});
  f.relay=relay;
  await relay.start(f.sup,[f.oc]);
  // Drive the supervisor's kickoff through the first scheduled capture timer.
  await new Promise(resolve=>setImmediate(resolve));
  f.replies.s={text:JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Cancel me'}]}),turnKey:'s1'};
  for(const [id,fn] of [...f.timers]){f.timers.delete(id);fn();}
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.starts.length,1);
  // Wait until the OpenCode job is actually awaited before stopping the relay.
  while(!f.awaits.length)await new Promise(resolve=>setImmediate(resolve));
  const stopped=await relay.stop();
  assert.equal(stopped.status,'stopped');
  assert.equal(f.cancels.length,1);assert.equal(f.cancels[0].jobId,'attempt-cancel');
  release({status:'completed',reply:'late reply'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!f.stored.some(([id])=>id==='oc1'));
  assert.ok(!f.sent.some(([,text])=>text.includes('late reply')));
});

test('restart recovers a persisted OpenCode job by attempt id without starting a duplicate',async()=>{
  const lane=p=>({...p,phase:'idle',queue:[],reason:null,generationSeen:false});
  const oc=lane({type:'opencode',targetId:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1'});
  oc.phase='sending';oc.attemptId='attempt-persisted';oc.queue=[{text:'Persisted task',fromAgentId:'s'}];oc.inFlight=null;
  const recoveredJob={id:'attempt-persisted',status:'completed',reply:'Recovered OpenCode reply',sessionId:'ses_recovered',
    tokens:{input:1,output:1,reasoning:0,cache:{read:0,write:0},total:2},cost:0.002,model:'opencode/deepseek-v4.1-flash-free'};
  const f=opencodeFixture({status:'running',supervisor:lane({id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s'}),
    workers:[oc],sends:1,rounds:0,protocolMode:true,workerRequests:[]},{
    recover:async()=>recoveredJob,
    awaitImpl:async()=>recoveredJob,
  });
  await f.relay.ready();
  await f.relay.kick();
  assert.deepEqual(f.recovers,[['oc1','attempt-persisted']]);
  assert.equal(f.starts.length,0,'no new job was started');
  assert.equal(f.awaits.length,1);assert.equal(f.awaits[0][1],'attempt-persisted');
  assert.deepEqual(f.sent,[['s','Worker oc1:\nRecovered OpenCode reply']]);
  assert.equal(f.state().workers[0].phase,'idle');
  assert.equal(f.state().workers[0].lastJob.sessionId,'ses_recovered');
  await f.relay.stop();
});

test('two native OpenCode workers run in parallel and persist independent complete replies',async()=>{
  const sup={id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s',phase:'idle',queue:[],reason:null};
  const oc=(id)=>({type:'opencode',targetId:'opencode',id,conversationId:'opencode:'+id,url:'opencode://worker/'+id,model:'opencode/deepseek-v4.1-flash-free'});
  const sent=[],stored=[],starts=[],awaits=[],pending=new Map(),timers=new Map();
  let state=null,seq=0,attempt=0,awake=false;
  const dispatch=JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Native task one'},{workerId:'oc2',text:'Native task two'}]});
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},
    agent:async id=>id==='s'?sup:null,check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async(id,text)=>{sent.push([id,text]);return {status:'verified',detail:{submittedUserTurnId:'u'+sent.length,generatingIndicator:true}};},
    capture:async(id,a)=>({afterUserTurnId:a,text:dispatch,turnKey:'s1'}),
    storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    newAttemptId:()=>'00000000-0000-4000-8000-'+String(++attempt).padStart(12,'0'),
    opencodeStart:async(peer,prompt,attemptId)=>{starts.push([peer.id,prompt,attemptId]);return {status:'accepted',jobId:attemptId};},
    opencodeAwait:(peer,jobId)=>{awaits.push([peer.id,jobId]);return new Promise(resolve=>pending.set(peer.id+':'+jobId,resolve));},
    opencodeCancel:async()=>{},opencodeRecover:async()=>null,
    schedule:fn=>{timers.set(++seq,fn);return seq;},unschedule:id=>timers.delete(id)});
  await relay.start(sup,[oc('oc1'),oc('oc2')]);
  await relay.kick();
  for(const [id,fn] of [...timers]){timers.delete(id);fn();}
  const tick=async()=>new Promise(resolve=>setImmediate(resolve));
  for(let i=0;i<40&&!awake;i++){await tick();if(starts.length===2&&awaits.length===2)awake=true;}
  assert.deepEqual(starts.map(x=>x[0]),['oc1','oc2']);
  assert.deepEqual(starts.map(x=>x[1]),['Native task one','Native task two']);
  assert.notEqual(starts[0][2],starts[1][2]);
  assert.deepEqual(awaits.map(x=>x[0]),['oc1','oc2']);
  const resolveJob=(peer,jobId,text)=>pending.get(peer+':'+jobId)({id:jobId,status:'completed',reply:text,
    sessionId:'ses_'+peer,tokens:{input:2,output:1,reasoning:0,cache:{read:0,write:0},total:3},cost:0.001,model:'opencode/deepseek-v4.1-flash-free'});
  resolveJob('oc1',starts[0][2],'OC one');
  resolveJob('oc2',starts[1][2],'OC two');
  const native=()=>stored.filter(([id])=>id==='oc1'||id==='oc2');
  for(let i=0;i<60&&native().length<2;i++)await tick();
  for(let i=0;i<40;i++){const s=JSON.stringify(state);if(s.includes('Worker oc1:\\nOC one')&&s.includes('Worker oc2:\\nOC two'))break;await tick();}
  assert.equal(native().length,2);
  const one=stored.find(([id])=>id==='oc1')?.[1],two=stored.find(([id])=>id==='oc2')?.[1];
  assert.equal(one.text,'OC one');assert.equal(two.text,'OC two');
  assert.equal(one.jobId,starts[0][2]);assert.equal(two.jobId,starts[1][2]);
  assert.equal(one.sessionId,'ses_oc1');assert.equal(two.sessionId,'ses_oc2');
  const stateText=JSON.stringify(state);
  assert.ok(stateText.includes('Worker oc1:\\nOC one'));
  assert.ok(stateText.includes('Worker oc2:\\nOC two'));
  const snap=relay.snapshot();
  assert.equal(snap.workers[0].lastJob.reply,undefined);
  assert.equal(snap.workers[0].lastJob.jobId,starts[0][2]);
  assert.equal(snap.workers[0].lastJob.sessionId,'ses_oc1');
  assert.equal(snap.workers[1].lastJob.jobId,starts[1][2]);
  assert.equal(starts.length,2,'no duplicate starts');
  await relay.stop();
});

test('CLI Supervisor (Claude) runs through the shared job lifecycle, dispatches to a CLI worker and resumes its session',async()=>{
  const sup={type:'claude',targetId:'claude',provider:'claude',id:'sup1',workerId:'sup1',conversationId:'claude:sup1',url:'claude://worker/sup1',model:'sonnet',projectDir:'C:/work',sessionId:'ses-sup-prev'};
  const oc={type:'opencode',targetId:'opencode',provider:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1',model:'opencode/x',projectDir:'C:/work'};
  const starts=[],stored=[],cancels=[],pending=new Map();let state=null,seq=0;
  const relay=createRelay({load:async()=>state,save:async r=>{state=structuredClone(r);},agent:async()=>null,check:async()=>null,gate:async()=>({}),sample:async()=>({status:'READY'}),
    send:async()=>{throw Error('no browser send');},capture:async()=>null,storeReply:async(id,r)=>stored.push([id,r]),seenReply:async()=>false,cancelSend:()=>{},
    newAttemptId:()=>'attempt-'+(++seq),
    opencodeStart:async(peer,prompt,attemptId)=>{starts.push({id:peer.id,prompt,attemptId,session:peer.lastJob?.sessionId||peer.sessionId||null});return {status:'accepted',jobId:attemptId};},
    opencodeAwait:(peer,jobId)=>{assert.equal(peer.type==='claude'||peer.type==='opencode'||peer.targetId==='claude'||peer.targetId==='opencode',true);return new Promise(resolve=>pending.set(jobId,resolve));},
    opencodeCancel:async peer=>{cancels.push(peer.id);},opencodeRecover:async()=>null,settleMs:1,schedule:()=>0,unschedule:()=>{}});
  const tick=()=>new Promise(r=>setImmediate(r));
  const waitFor=async(fn,label)=>{for(let i=0;i<100;i++){if(fn())return;await tick();}throw Error('Timed out: '+label);};
  const reply=(jobId,text,sessionId)=>{assert.ok(pending.has(jobId),'pending CLI job '+jobId);const resolve=pending.get(jobId);pending.delete(jobId);resolve({id:jobId,status:'completed',reply:text,turnKey:'tk-'+jobId,sessionId});};
  await relay.start(sup,[oc]);
  await waitFor(()=>pending.has(starts[0]?.attemptId),'supervisor kickoff job');
  assert.equal(starts[0].id,'sup1');
  assert.match(starts[0].prompt,/You are the Supervisor/);
  assert.equal(starts[0].session,'ses-sup-prev','previous Claude supervisor session resumed');
  reply(starts[0].attemptId,JSON.stringify({action:'dispatch',tasks:[{workerId:'oc1',text:'Do CLI work'}]}),'ses-sup-1');
  await waitFor(()=>pending.has(starts[1]?.attemptId),'worker job');
  assert.deepEqual([starts[1].id,starts[1].prompt],['oc1','Do CLI work']);
  assert.equal(starts[1].session,null);
  reply(starts[1].attemptId,'CLI worker done','ses-oc-1');
  await waitFor(()=>pending.has(starts[2]?.attemptId),'report to supervisor');
  assert.equal(starts[2].id,'sup1');
  assert.ok(starts[2].prompt.includes('Worker oc1:\n')&&starts[2].prompt.includes('CLI worker done'));
  assert.equal(starts[2].session,'ses-sup-1','new Claude supervisor session id is reused');
  assert.ok(stored.some(([id,r])=>id==='oc1'&&r.text==='CLI worker done'&&r.sessionId==='ses-oc-1'));
  assert.equal(relay.snapshot().supervisor.lastJob.sessionId,'ses-sup-1');
  reply(starts[2].attemptId,'DRVO_DONE','ses-sup-2');
  await waitFor(()=>relay.snapshot()?.status==='completed','completion');
  assert.equal(state.rounds,1);
  assert.ok(cancels.includes('sup1'));
});

test('restart marks an OpenCode send without a backend receipt as blocked and never resends',async()=>{
  const lane=p=>({...p,phase:'idle',queue:[],reason:null,generationSeen:false});
  const oc=lane({type:'opencode',targetId:'opencode',id:'oc1',conversationId:'opencode:oc1',url:'opencode://worker/oc1'});
  oc.phase='sending';oc.attemptId='attempt-missing';oc.queue=[{text:'Uncertain task',fromAgentId:'s'}];
  const f=opencodeFixture({status:'running',supervisor:lane({id:'s',conversationId:'supervisor',targetId:'mock',url:'mock:s'}),
    workers:[oc],sends:1,rounds:0,protocolMode:true,workerRequests:[]});
  await f.relay.ready();
  await f.relay.kick();
  assert.deepEqual(f.recovers,[['oc1','attempt-missing']]);
  assert.equal(f.starts.length,0);
  assert.equal(f.state().workers[0].phase,'blocked');
  assert.equal(f.state().workers[0].reason,'interrupted-operation; check conversation');
  assert.equal(f.sent.length,0);
  assert.equal(f.cancels.length,1);
  await f.relay.stop();
});


test('Supervisor alias change after a captured reply stays idle without rereading the reply',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,1));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'u1',latestUserTurnAliases:['u1','wrapper-1']};
  await f.answer('s','DRVO_WAIT','s1');
  f.samples.s={status:'READY',latestUserTurnId:'wrapper-1',latestUserTurnAliases:['u1','wrapper-1']};
  await f.relay.onSample('s',f.samples.s);await f.fire();
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.deepEqual(f.captured,[['s','u1']]);
  assert.equal(f.stored.length,1);
  await f.relay.stop();
});
test('historical Supervisor marker from before verified submission does not supersede its anchor',async()=>{
  const f=runtimeFixture(null,{send:async()=>({status:'verified',detail:{submittedUserTurnId:'current-u',submittedUserTurnAliases:['current-u','current-wrapper'],previousUserTurnIds:['old-u','old-wrapper'],generatingIndicator:true}})});
  await f.relay.start(f.sup,f.workers.slice(0,1));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'old-wrapper',latestUserTurnAliases:['old-u','old-wrapper']};
  f.replies.s={text:'Historical response',turnKey:'historic'};
  await f.relay.onSample('s',f.samples.s);await f.fire();
  assert.equal(f.relay.snapshot().supervisor.phase,'waiting-response');
  assert.deepEqual(f.captured,[]);
  f.samples.s={status:'READY',latestUserTurnId:'current-wrapper',latestUserTurnAliases:['current-u','current-wrapper']};
  await f.answer('s','DRVO_WAIT','current-r');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.equal(f.stored.length,1);
  assert.equal(f.stored[0][1].turnKey,'current-r');
  await f.relay.stop();
});
test('stale notification cannot override a freshly sampled Supervisor turn',async()=>{
  const f=runtimeFixture();await f.relay.start(f.sup,f.workers.slice(0,1));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'u1'};
  await f.answer('s','DRVO_WAIT','s1');
  await f.relay.onSample('s',{status:'READY',latestUserTurnId:'stale-old'});
  await f.fire();
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.deepEqual(f.captured,[['s','u1']]);
  await f.relay.stop();
});
test('Freebuff identity churn with an unchanged assistant reply never logs a manual turn or stops',async()=>{
  const logs=[];
  const f=runtimeFixture(null,{log:(event,msg)=>logs.push([event,msg])});
  await f.relay.start(f.sup,f.workers.slice(0,1));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'u1'};
  await f.answer('s','DRVO_WAIT','s1');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');assert.equal(f.stored.length,1);
  logs.length=0;
  for(const id of ['remount-1','remount-2']){
    f.samples.s={status:'READY',latestUserTurnId:id,latestUserTurnAliases:[id],latestAssistantTurnId:'s1',latestAssistantTurnAliases:['s1']};
    await f.relay.onSample('s',f.samples.s);await f.fire();
  }
  assert.equal(f.relay.snapshot().status,'running');
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.equal(logs.filter(([e])=>e==='relay.manual-turn').length,0);
  assert.equal(f.stored.length,1);assert.equal(f.sent.length,1);
  f.samples.s={status:'READY',latestUserTurnId:'owner-2',latestAssistantTurnId:'owner-reply'};
  f.replies.s={text:'DRVO_WAIT',turnKey:'owner-reply'};
  await f.relay.onSample('s',f.samples.s);await f.fire();
  assert.equal(logs.filter(([e])=>e==='relay.manual-turn').length,1);
  assert.equal(f.stored.length,2);assert.equal(f.state().status,'running');
  f.samples.s={status:'READY',latestUserTurnId:'owner-2-remount',latestAssistantTurnId:'owner-reply'};
  await f.relay.onSample('s',f.samples.s);await f.fire();
  assert.equal(logs.filter(([e])=>e==='relay.manual-turn').length,1);
  assert.equal(f.stored.length,2);assert.equal(f.sent.length,1);
  await f.relay.stop();
});
test('recapturing an already stored reply after identity churn never stops the loop or logs duplicate manual turns',async()=>{
  const logs=[];
  const f=runtimeFixture(null,{log:(event,msg)=>logs.push([event,msg])});
  await f.relay.start(f.sup,f.workers.slice(0,1));await f.relay.kick();
  f.samples.s={status:'READY',latestUserTurnId:'u1'};
  await f.answer('s','DRVO_WAIT','s1');
  assert.equal(f.stored.length,1);
  logs.length=0;
  for(const id of ['churn-1','churn-2']){
    f.samples.s={status:'READY',latestUserTurnId:id};
    f.replies.s={text:'DRVO_WAIT',turnKey:'s1'};
    await f.relay.onSample('s',f.samples.s);await f.fire();
  }
  assert.equal(f.relay.snapshot().status,'running');
  assert.equal(f.relay.snapshot().reason,null);
  assert.equal(f.relay.snapshot().supervisor.phase,'idle');
  assert.equal(f.stored.length,1);assert.equal(f.sent.length,1);
  assert.equal(logs.filter(([e])=>e==='relay.manual-turn').length,0);
  f.samples.s={status:'READY',latestUserTurnId:'owner-3'};
  f.replies.s={text:'DRVO_WAIT',turnKey:'owner-reply'};
  await f.relay.onSample('s',f.samples.s);await f.fire();
  assert.equal(f.stored.length,2);assert.equal(f.state().status,'running');
  assert.equal(logs.filter(([e])=>e==='relay.manual-turn').length,1);
  await f.relay.stop();
});
