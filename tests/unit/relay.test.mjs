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
test('does not forward a repeated reply turn or resend after stop',async()=>{
  const f=fixture();await f.relay.start(supervisor,worker);await f.flush();
  f.replies.s={text:'order',turnKey:'s1'};await f.fire();
  f.replies.w={text:'result',turnKey:'w1'};await f.fire();
  f.replies.s={text:'order',turnKey:'s1'};await f.fire();
  assert.equal(f.state().reason,'reply-already-captured');assert.equal(f.sent.length,3);
  await f.relay.stop();await f.flush();assert.equal(f.sent.length,3);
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
