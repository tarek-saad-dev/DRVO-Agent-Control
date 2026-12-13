import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orchestrator, MemoryStore } from '../../src/orchestrator/orchestrator.js';
import { SimulatedTransport } from '../../src/orchestrator/sim-transport.js';
import { fitMissionInstruction } from '../../src/orchestrator/work-model.js';
import { completedInboxTurn, nextRelayStep, packetIdentity, parseSupervisionPacket } from '../../src/orchestrator/supervision-packet.js';

const mission = { objective: 'Fix booking', scope: 'Pricing and capacity', outOfScope: 'Unrelated infrastructure', instructions: 'Verify before completion' };
const setup = (store = null, requirements = '') => {
  const transport = new SimulatedTransport();
  const o = new Orchestrator({ transport, store });
  o.addProject({ id:'p' });
  for (const [id,role] of [['w','executor'],['s','supervisor']]) o.addAgent({ id, role, projectId:'p', adapterId:'chrome-chatgpt' });
  o.setAgentSupervisor('w','s');
  o.createTask({ id:'t', projectId:'p', title:'Booking', executorId:'w', criteria:['Price verified','Capacity verified'], mission, requirements });
  return { o, transport };
};
const workerResult = (claimed=[]) => ({
  summary:'Price implemented; capacity needs more work.', claimed,
  refs:{repos:[],files:[],branches:[],commits:['abc123'],prs:[]},
  tests:[{name:'Price',result:'PASS',note:'reported by worker'}], remaining:'Capacity', proposedNext:'Check capacity',
});
const reviewResult = (verdict='approved', reworkCriteria=[]) => ({ verdict, notes:'Check capacity within scope', reworkCriteria, evidence:'Recorded review of the price test' });
const packet = (o,id,result,overrides={}) => JSON.stringify({...packetIdentity(o.state.tasks[id],o.state.tasks.t),...overrides,result});
function markSent(o,id) {
  const u=o.state.tasks[id];
  assert.equal(u.status,'awaiting-operator');
  o.operatorSent(id,{agentId:u.agentId,outcome:'verified',code:'manual'});
}
const pending = (o,kind) => Object.values(o.state.tasks).find(t=>t.kind===kind && t.status==='awaiting-operator');

test('worker result identity and fields are checked before mutating the live task',()=>{
  const {o,transport}=setup();
  markSent(o,'t');
  const r=workerResult(['t:c1']);
  for(const overrides of [{projectId:'other'},{rootId:'another'},{unitId:'old'},{agentId:'s'},{round:9},{missionVersion:2}]){
    assert.throws(()=>o.operatorPacket('t',packet(o,'t',r,overrides)),/packet-identity-mismatch/);
  }
  assert.throws(()=>o.operatorPacket('t','not json'),/packet-invalid-json/);
  assert.throws(()=>o.operatorPacket('t',packet(o,'t',workerResult(['other:c1']))),/packet-invalid-criteria/);
  assert.throws(()=>o.operatorPacket('t',packet(o,'t',{...r,mission:{scope:'other'}})),/packet-invalid-fields/);
  assert.throws(()=>o.operatorPacket('t',packet(o,'t',{...r,summary:'x'.repeat(601)})),/packet-invalid-text-length/);
  assert.equal(o.state.tasks.t.status,'awaiting-response');
  assert.equal(o.state.tasks.t.criteria[0].state,'open');
  assert.equal(transport.sent.length,0);
});
test('partial work goes to the assigned supervisor before any continuation; duplicate packets are refused',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  assert.match(o.state.tasks.t.prepared,/drvo-supervision\/1/);
  markSent(o,'t');
  const raw=packet(o,'t',workerResult(['t:c1']));
  o.operatorPacket('t',raw);
  assert.throws(()=>o.operatorPacket('t',raw),/not-awaiting-result/);
  const review=pending(o,'review');
  assert.ok(review);
  assert.equal(review.agentId,'s');
  assert.match(review.prepared,/Capacity needs more work|capacity needs more work/);
  assert.match(review.prepared,/Unrelated infrastructure/);
  assert.equal(pending(o,'work'),undefined);
  assert.equal(o.state.tasks.t.criteria[0].state,'under-review');
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.state.tasks.t.workerReport.proposedNext,'Check capacity');
  markSent(restored,review.id);
  restored.operatorPacket(review.id,packet(restored,review.id,reviewResult()));
  assert.equal(restored.state.tasks.t.criteria[0].state,'verified');
  assert.equal(restored.state.tasks.t.criteria[1].state,'open');
  const next=pending(restored,'work');
  assert.ok(next);
  assert.match(next.prepared,/Check capacity within scope/);
  assert.equal(restored.state.tasks[review.id].supervisorDecision.verdict,'approved');
  markSent(restored,next.id);
  restored.operatorPacket(next.id,packet(restored,next.id,workerResult(['t:c2'])));
  const finalReview=pending(restored,'review');
  markSent(restored,finalReview.id);
  restored.operatorPacket(finalReview.id,packet(restored,finalReview.id,reviewResult()));
  assert.equal(restored.rootStatus('t'),'accepted');
  assert.equal(transport.sent.length,0,'live dispatch remains operator-mediated');
});
test('zero claimed criteria still reaches supervisor; rework is bounded and cannot verify work',()=>{
  const {o}=setup();
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult()));
  let review=pending(o,'review');
  assert.ok(review);
  assert.deepEqual(review.reviewCriteria,[]);
  assert.equal(pending(o,'work'),undefined);
  markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,reviewResult('rework')));
  const next=pending(o,'work');
  assert.ok(next);
  assert.equal(next.checklist.length,2);
  assert.ok(o.state.tasks.t.criteria.every(c=>c.state==='open'));
});
test('review packets cannot approve unreviewed criterion IDs or combine approval and rework',()=>{
  const {o}=setup();
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  const review=pending(o,'review');
  markSent(o,review.id);
  assert.throws(()=>o.operatorPacket(review.id,packet(o,review.id,reviewResult('rework',['t:c2']))),/packet-invalid-criteria/);
  assert.throws(()=>o.operatorPacket(review.id,packet(o,review.id,reviewResult('approved',['t:c1']))),/packet-conflicting-verdict/);
  assert.equal(o.state.tasks[review.id].status,'awaiting-response');
});


test('explicit COMPLETE cannot approve incomplete work; CONTINUE and COMPLETE are separate actions',()=>{
  const {o}=setup();
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  const review=pending(o,'review');markSent(o,review.id);
  assert.throws(()=>o.operatorPacket(review.id,packet(o,review.id,{...reviewResult(),action:'COMPLETE'})),/mission-completion-criteria-not-met/);
  assert.throws(()=>o.operatorPacket(review.id,packet(o,review.id,{...reviewResult(),action:'REDIRECT'})),/packet-action-verdict-mismatch/);
  assert.equal(o.state.tasks[review.id].status,'awaiting-response');
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult(),action:'CONTINUE'}));
  const next=pending(o,'work');markSent(o,next.id);
  o.operatorPacket(next.id,packet(o,next.id,workerResult(['t:c2'])));
  const finalReview=pending(o,'review');markSent(o,finalReview.id);
  assert.throws(()=>o.operatorPacket(finalReview.id,packet(o,finalReview.id,{...reviewResult(),action:'CONTINUE'})),/mission-use-complete/);
  o.operatorPacket(finalReview.id,packet(o,finalReview.id,{...reviewResult(),action:'COMPLETE'}));
  assert.equal(o.rootStatus('t'),'accepted');
  assert.equal(o.state.tasks.t.lastSupervisorDecision.action,'COMPLETE');
});
for(const action of ['REDIRECT','REWORK','VERIFY','PRIORITIZE']){
  test(action+' sends correction to remaining work without crediting unverified claims',()=>{
    const {o}=setup();markSent(o,'t');
    o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
    const review=pending(o,'review');markSent(o,review.id);
    o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework',['t:c1']),action}));
    const next=pending(o,'work');assert.ok(next);
    assert.match(next.prepared,new RegExp(action));
    assert.ok(o.state.tasks.t.criteria.every(c=>c.state!=='verified'));
    assert.equal(o.state.tasks.t.lastSupervisorDecision.action,action);
  });
}
for(const action of ['STOP_LOOP','ESCALATE']){
  test(action+' holds work for owner and persists decision',async()=>{
    const store=new MemoryStore();const {o,transport}=setup(store);markSent(o,'t');
    o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
    const review=pending(o,'review');markSent(o,review.id);
    o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action}));
    assert.equal(o.rootStatus('t'),'blocked');
    assert.equal(pending(o,'work'),undefined);
    assert.equal(o.requestReview('t'),false);
    await o.flush();
    const restored=await Orchestrator.restore({store,transport});
    assert.equal(restored.state.tasks.t.lastSupervisorDecision.action,action);
    assert.match(restored.handover('s'),new RegExp(action));
    restored.resolveBlocker('t',restored.state.tasks.t.blockers[0].id,'Reviewed by owner');
    assert.equal(restored.requestReview('t'),true);
    assert.equal(pending(restored,'review').agentId,'s');
  });
}
test('identical no-progress reports in distinct work rounds stop the loop',()=>{
  const {o}=setup();markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult()));
  let review=pending(o,'review');markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
  const next=pending(o,'work');markSent(o,next.id);
  o.operatorPacket(next.id,packet(o,next.id,workerResult()));
  review=pending(o,'review');markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
  assert.equal(o.rootStatus('t'),'blocked');
  assert.equal(o.state.tasks.t.lastSupervisorDecision.action,'STOP_LOOP');
  assert.equal(pending(o,'work'),undefined);
});


test('mission packets cannot be bypassed through the legacy manual result endpoint',()=>{
  const {o}=setup();markSent(o,'t');
  assert.throws(()=>o.operatorResult('t',workerResult(['t:c1'])),/mission-packet-required/);
  assert.equal(o.state.tasks.t.status,'awaiting-response');
  assert.throws(()=>o.verifyCriteria('t',['t:c1'],{note:'Not yet reported'}),/mission-criterion-not-claimed/);
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  const review=pending(o,'review');markSent(o,review.id);
  assert.throws(()=>o.operatorResult(review.id,reviewResult()),/mission-packet-required/);
  assert.equal(o.state.tasks[review.id].status,'awaiting-response');
});
test('mission cannot change scope or start competing work while awaiting supervision',()=>{
  const {o}=setup();markSent(o,'t');
  assert.throws(()=>o.updateTask('t',{requirements:'Unrelated project'}),/mission-contract-immutable/);
  assert.throws(()=>o.updateTask('t',{addCriteria:['Unrelated feature']}),/mission-contract-immutable/);
  assert.throws(()=>o.updateTask('t',{removeCriteria:['t:c2']}),/mission-contract-immutable/);
  o.addAgent({id:'replacement',role:'supervisor',projectId:'p',adapterId:'chrome-chatgpt'});
  assert.throws(()=>o.updateTask('t',{supervisorId:'replacement'}),/mission-assignment-in-flight/);
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  const review=pending(o,'review');
  assert.throws(()=>o.reopenCriteria('t',['t:c1'],{note:'Try again'}),/mission-review-or-work-pending/);
  assert.equal(pending(o,'work'),undefined);
  assert.match(review.prepared,/t:c1=under-review/);
  assert.match(review.prepared,/t:c2=open/);
  assert.match(review.prepared,/Current-round reported test results/);
  assert.match(review.prepared,/reported by worker/);
  assert.equal(o.state.tasks.t.supervisorId,'s');
});


test('mission pause persists, refuses new sends and resumes without duplicate work',async()=>{
  const store=new MemoryStore();const {o,transport}=setup(store);
  assert.equal(o.state.tasks.t.status,'awaiting-operator');
  assert.equal(o.setMissionPaused('t',true),true);
  assert.equal(o.rootStatus('t'),'paused');
  assert.equal(o.state.tasks.t.status,'queued');
  assert.throws(()=>o.beginOperatorSend('t','w'),/not-awaiting-send/);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.rootStatus('t'),'paused');
  assert.match(restored.handover('w'),/Mission paused by owner/);
  restored.setMissionPaused('t',false);
  assert.equal(restored.state.tasks.t.status,'awaiting-operator');
  assert.equal(restored.state.tasks.t.attempts,0);
  assert.equal(transport.sent.length,0);
});
test('mission pause accepts already-sent result but does not prepare supervisor review until resumed',()=>{
  const {o}=setup();
  markSent(o,'t');
  o.setMissionPaused('t',true);
  assert.equal(o.nextAction('t').record,true);
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  assert.equal(pending(o,'review'),undefined);
  assert.equal(o.rootStatus('t'),'paused');
  assert.match(o.handover('s'),/Last worker report/);
  assert.match(o.handover('s'),/Pending steps/);
  o.setMissionPaused('t',false);
  assert.equal(pending(o,'review').agentId,'s');
});
test('pausing one mission does not pause its worker or shared supervisor session',()=>{
  const {o}=setup();
  o.setMissionPaused('t',true);
  o.createTask({id:'independent',projectId:'p',title:'Second mission',executorId:'w',criteria:['Second check'],mission});
  assert.equal(o.state.tasks.independent.status,'awaiting-operator');
  assert.equal(o.state.agents.w.session,'active');
  assert.equal(o.state.agents.s.session,'active');
  assert.equal(o.state.tasks.t.status,'queued');
});

test('paused mission refuses conversation replacement until pending result is recorded',()=>{
  const {o}=setup();markSent(o,'t');o.setMissionPaused('t',true);
  assert.throws(()=>o.replaceConversation('w',{key:'new-worker',url:'https://chatgpt.com/c/new'}),/mission-result-pending-before-replacement/);
  assert.equal(o.state.agents.w.conversation.key,'w');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  const r=o.replaceConversation('w',{key:'new-worker',url:'https://chatgpt.com/c/new'});
  assert.equal(r.agentId,'w');
  assert.match(r.handover,/Last worker report/);
  assert.equal(o.state.tasks.t.missionPaused,true);
  assert.equal(o.state.tasks.t.supervisorId,'s');
});
test('claimed send stopped before submission cannot revive a paused or cancelled mission',async()=>{
  for(const cancel of [false,true]){
    const {o}=setup();
    await o.beginOperatorSend('t','w');
    if(cancel)o.cancelTask('t');else o.setMissionPaused('t',true);
    o.operatorSent('t',{agentId:'w',outcome:'stopped',code:'fixture'});
    assert.equal(o.state.tasks.t.status,cancel?'cancelled':'queued');
    assert.equal(o.state.tasks.t.attempts,0);
    assert.equal(pending(o,'work'),undefined);
  }
});


test('shared supervisor serializes worker reviews in FIFO order and rejects cross-worker packets',async()=>{
  const store=new MemoryStore();const {o,transport}=setup(store);
  o.addAgent({id:'w2',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'w3',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  for(const id of ['w2','w3']){
    o.setAgentSupervisor(id,'s');
    o.createTask({id:'task-'+id,projectId:'p',title:'Mission '+id,executorId:id,criteria:['Independent check'],mission});
  }
  const pkg=(engine,id,result)=>JSON.stringify({...packetIdentity(engine.state.tasks[id],engine.state.tasks[engine.state.tasks[id].rootId]),result});
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1'])));
  markSent(o,'task-w2');
  o.operatorPacket('task-w2',pkg(o,'task-w2',workerResult(['task-w2:c1'])));
  markSent(o,'task-w3');
  o.operatorPacket('task-w3',pkg(o,'task-w3',workerResult(['task-w3:c1'])));
  let q=o.supervisorQueues().s;
  assert.equal(q.current.rootId,'t');
  assert.deepEqual(q.waiting.map(x=>x.rootId),['task-w2','task-w3']);
  o.setMissionPaused('task-w2',true);
  q=o.supervisorQueues().s;
  assert.deepEqual(q.waiting.map(x=>x.rootId),['task-w3']);
  assert.deepEqual(q.held.map(x=>x.rootId),['task-w2']);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  q=restored.supervisorQueues().s;
  assert.equal(q.current.rootId,'t');
  assert.equal(q.held[0].rootId,'task-w2');
  const first=q.current.unitId;
  markSent(restored,first);
  assert.throws(()=>restored.operatorPacket(first,pkg(restored,q.waiting[0].unitId,{...reviewResult(),action:'COMPLETE'})),/packet-identity-mismatch/);
  restored.operatorPacket(first,pkg(restored,first,{...reviewResult(),action:'CONTINUE'}));
  q=restored.supervisorQueues().s;
  assert.equal(q.current.rootId,'task-w3');
  assert.equal(restored.state.tasks['task-w2'].criteria[0].state,'under-review');
  assert.equal(restored.state.tasks['task-w3'].criteria[0].state,'under-review');
  restored.setMissionPaused('task-w2',false);
  assert.equal(restored.supervisorQueues().s.current.rootId,'task-w3');
  markSent(restored,q.current.unitId);
  restored.operatorPacket(q.current.unitId,pkg(restored,q.current.unitId,{...reviewResult(),action:'COMPLETE'}));
  assert.equal(restored.rootStatus('task-w3'),'accepted');
  assert.equal(restored.supervisorQueues().s.current.rootId,'task-w2');
  assert.equal(transport.sent.length,0);
});


test('reported failure in the tenth test cannot be approved or silently dropped',()=>{
  const {o}=setup();markSent(o,'t');
  const result=workerResult(['t:c1','t:c2']);
  result.tests=Array.from({length:10},(_,i)=>({name:'Check '+i,result:i===9?'FAIL':'PASS',note:'Worker reported'}));
  o.operatorPacket('t',packet(o,'t',result));
  const review=pending(o,'review');markSent(o,review.id);
  assert.equal(o.state.tasks.t.workerReport.tests.length,10);
  for(const decision of [{...reviewResult(),action:'COMPLETE'},reviewResult()]){
    assert.throws(()=>o.operatorPacket(review.id,packet(o,review.id,decision)),/mission-reported-tests-failed/);
  }
  assert.equal(o.state.tasks[review.id].status,'awaiting-response');
  assert.ok(o.state.tasks.t.criteria.every(c=>c.state==='under-review'));
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
  const next=pending(o,'work');assert.ok(next);
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.independentlyVerified,false);
  assert.deepEqual(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.failed,['Check 9']);
  markSent(o,next.id);
  const corrected=workerResult(['t:c1','t:c2']);
  corrected.tests.push({name:'Check 9',result:'PASS',note:'Rerun reported'});
  o.operatorPacket(next.id,packet(o,next.id,corrected));
  const final=pending(o,'review');markSent(o,final.id);
  o.operatorPacket(final.id,packet(o,final.id,{...reviewResult(),action:'COMPLETE'}));
  assert.equal(o.rootStatus('t'),'accepted');
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.status,'reported-only');
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.independentlyVerified,false);
});
test('absence of structured evidence is distinguished from worker-reported passing tests',()=>{
  const {o}=setup();markSent(o,'t');
  const result=workerResult(['t:c1']);
  result.refs={repos:[],files:[],branches:[],commits:[],prs:[]};result.tests=[];
  o.operatorPacket('t',packet(o,'t',result));
  const review=pending(o,'review');
  assert.match(review.prepared,/no-structured-evidence/);
  markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.status,'no-structured-evidence');
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.independentlyVerified,false);
});

test('omitting a previously failed test does not clear it in a later report',()=>{
  const {o}=setup();markSent(o,'t');
  const r=workerResult(['t:c1','t:c2']);
  r.tests=[{name:'Regression',result:'FAIL',note:'Failed'}];
  o.operatorPacket('t',packet(o,'t',r));
  const review=pending(o,'review');markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
  const next=pending(o,'work');markSent(o,next.id);
  o.operatorPacket(next.id,packet(o,next.id,workerResult(['t:c1','t:c2'])));
  const second=pending(o,'review');markSent(o,second.id);
  assert.throws(()=>o.operatorPacket(second.id,packet(o,second.id,{...reviewResult(),action:'COMPLETE'})),/mission-reported-tests-failed/);
  assert.throws(()=>o.verifyCriteria('t',['t:c1'],{note:'Manual approval'}),/mission-reported-tests-failed/);
});

test('only a whole pasted JSON code fence is accepted; identity validation still applies',()=>{
  const {o}=setup();markSent(o,'t');
  const raw=packet(o,'t',workerResult(['t:c1']));
  assert.throws(()=>o.operatorPacket('t','Explanation before JSON\n'+raw),/packet-invalid-json/);
  assert.throws(()=>o.operatorPacket('t','```json\n'+packet(o,'t',workerResult(['t:c1']),{agentId:'s'})+'\n```'),/packet-identity-mismatch/);
  assert.throws(()=>o.operatorPacket('t','```json\n'+raw+'\n```\nAnother response'),/packet-invalid-json/);
  assert.equal(o.state.tasks.t.status,'awaiting-response');
  o.operatorPacket('t','```json\r\n'+raw+'\r\n```');
  assert.ok(pending(o,'review'));
});


test('exact commit evidence belongs to the active round and does not approve criteria',()=>{
  const {o}=setup();markSent(o,'t');
  const result=workerResult(['t:c1']);
  result.refs.repos=['owner/repo'];result.refs.commits=['a'.repeat(40)];
  o.operatorPacket('t',packet(o,'t',result));
  const target=o.commitEvidenceTarget('t');
  const receipt={status:'commit-exists',source:'github-api',repo:'owner/repo',sha:'a'.repeat(40),checkedAt:'2026-12-12T00:00:00.000Z',ci:{status:'runs-observed',total:12,runs:[{id:42,name:'Clean build',status:'completed',conclusion:'failure'}]}};
  assert.throws(()=>o.recordCommitEvidence(target,{...receipt,sha:'b'.repeat(40)}),/mission-unverified-commit/);
  assert.throws(()=>o.recordCommitEvidence({...target,unitId:'stale'},receipt),/mission-stale-evidence/);
  const preparedReview=pending(o,'review');
  const before=preparedReview.prepared;
  assert.equal(o.recordCommitEvidence(target,receipt).sha,receipt.sha);
  assert.notEqual(preparedReview.prepared,before);
  assert.match(preparedReview.prepared,/Independent GitHub commit existence check/);
  assert.match(preparedReview.prepared,new RegExp(receipt.sha));
  assert.match(preparedReview.prepared,/Clean build/);
  assert.deepEqual(o.commitEvidenceTarget('t').existing.ci,receipt.ci);
  assert.equal(preparedReview.evidenceRefreshRequired,true);
  assert.equal(o.commitEvidenceTarget('t').existing.source,'github-api');
  assert.equal(o.state.tasks.t.criteria[0].state,'under-review');
  assert.notEqual(o.rootStatus('t'),'accepted');
  const review=pending(o,'review');markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult(),action:'CONTINUE'}));
  assert.equal(o.state.tasks.t.lastSupervisorDecision.commitEvidence.sha,receipt.sha);
  assert.equal(o.state.tasks.t.lastSupervisorDecision.evidenceAssessment.independentlyVerified,false);
  assert.throws(()=>o.recordCommitEvidence(target,receipt),/mission-exact-commit-required|mission-stale-evidence/);
});
test('ambiguous or abbreviated commit references cannot initiate independent lookup',()=>{
  for(const refs of [{repos:['owner/repo','owner/other'],commits:['a'.repeat(40)]},{repos:['owner/repo'],commits:['abcdef0']},{repos:['../repo'],commits:['a'.repeat(40)]}]){
    const {o}=setup();markSent(o,'t');
    const result=workerResult(['t:c1']);Object.assign(result.refs,refs);
    o.operatorPacket('t',packet(o,'t',result));
    assert.throws(()=>o.commitEvidenceTarget('t'),/mission-exact-commit-required/);
  }
});

test('a commit check after a review was sent never rewrites that instruction',()=>{
  const {o}=setup();markSent(o,'t');
  const result=workerResult(['t:c1']);
  result.refs.repos=['owner/repo'];result.refs.commits=['a'.repeat(40)];
  o.operatorPacket('t',packet(o,'t',result));
  const review=pending(o,'review');const before=review.prepared;
  markSent(o,review.id);
  const target=o.commitEvidenceTarget('t');
  o.recordCommitEvidence(target,{status:'commit-exists',source:'github-api',repo:target.repo,sha:target.sha,checkedAt:'2026-12-12T00:00:00.000Z'});
  assert.equal(review.status,'awaiting-response');
  assert.equal(review.prepared,before);
  assert.notEqual(review.evidenceRefreshRequired,true);
});


test('named mission rework repeats only affected criteria and reviews all remaining claims after restoration',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1','t:c2'])));
  const review=pending(o,'review');
  markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework',['t:c2']),action:'REWORK'}));
  const criteria=o.state.tasks.t.criteria;
  assert.equal(criteria[0].state,'claimed');
  assert.equal(criteria[1].state,'rework');
  assert.ok(criteria[0].evidence.some(e=>e.kind==='executor-claim'));
  assert.ok(!criteria[0].evidence.some(e=>e.kind==='supervisor-review'));
  assert.deepEqual(pending(o,'work').checklist.map(i=>i.text),['Capacity verified']);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  const correction=pending(restored,'work');
  assert.deepEqual(correction.checklist.map(i=>i.text),['Capacity verified']);
  markSent(restored,correction.id);
  restored.operatorPacket(correction.id,packet(restored,correction.id,workerResult(['t:c2'])));
  const finalReview=pending(restored,'review');
  assert.deepEqual(finalReview.reviewCriteria,['t:c1','t:c2']);
  assert.notEqual(restored.rootStatus('t'),'accepted');
  markSent(restored,finalReview.id);
  restored.operatorPacket(finalReview.id,packet(restored,finalReview.id,{...reviewResult(),action:'COMPLETE'}));
  assert.equal(restored.rootStatus('t'),'accepted');
  assert.ok(restored.state.tasks.t.criteria.every(c=>c.state==='verified'));
  assert.equal(transport.sent.length,0);
});

test('mission instruction budget keeps required sections whole and explicitly omits secondary sections',()=>{
  const core='MANDATORY '+ 'x'.repeat(3000);
  const text=fitMissionInstruction([core,'Criterion: finish all checks'],['oversized '+ 'y'.repeat(2000),'short context']);
  assert.ok(text.length<=4000);
  assert.ok(text.includes(core));
  assert.ok(text.includes('Criterion: finish all checks'));
  assert.ok(text.includes('short context'));
  assert.ok(!text.includes('oversized'));
  assert.match(text,/secondary context omitted/);
  assert.throws(()=>fitMissionInstruction(['x'.repeat(4001)],[]),/mission-instruction-too-long/);
});

test('oversized owner requirements hold work without preparing or dispatching, including after restoration',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  o.createTask({id:'oversized',projectId:'p',title:'Large mission',executorId:'w',criteria:['All mandatory criteria'],mission,requirements:'r'.repeat(4000)});
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',workerResult(['t:c1','t:c2'])));
  const review=pending(o,'review');
  markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult(),action:'COMPLETE'}));
  assert.equal(o.state.tasks.oversized.status,'blocked');
  assert.equal(o.state.tasks.oversized.blockedReason,'mission-instruction-too-long');
  assert.equal(o.state.tasks.oversized.prepared,null);
  assert.equal(o.state.tasks.oversized.attempts,0);
  assert.match(o.nextAction('oversized').text,/Nothing sent.*split the mission/);
  await assert.rejects(async()=>o.beginOperatorSend('oversized','w'),/not-awaiting-send/);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.state.tasks.oversized.status,'blocked');
  assert.equal(restored.state.tasks.oversized.prepared,null);
  assert.equal(transport.sent.length,0);
});

test('oversized latest worker report cannot disappear from a supervisor review',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store,'r'.repeat(2000));
  markSent(o,'t');
  const report={...workerResult(['t:c1','t:c2']),summary:'s'.repeat(600),remaining:'r'.repeat(300),proposedNext:'n'.repeat(300)};
  o.operatorPacket('t',packet(o,'t',report));
  const review=Object.values(o.state.tasks).find(u=>u.kind==='review');
  assert.ok(review);
  assert.equal(review.status,'blocked');
  assert.equal(review.blockedReason,'mission-instruction-too-long');
  assert.equal(review.prepared,null);
  assert.equal(review.attempts,0);
  assert.equal(o.state.tasks.t.workerReport.summary,report.summary);
  assert.notEqual(o.rootStatus('t'),'accepted');
  await assert.rejects(async()=>o.beginOperatorSend(review.id,'s'),/not-awaiting-send/);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.state.tasks[review.id].status,'blocked');
  assert.equal(restored.state.tasks.t.workerReport.summary,report.summary);
  assert.equal(transport.sent.length,0);
});

test('oversized review cannot strand the next eligible worker at a shared supervisor',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store,'r'.repeat(2000));
  o.addAgent({id:'w2',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.setAgentSupervisor('w2','s');
  o.createTask({id:'second',projectId:'p',title:'Short mission',executorId:'w2',criteria:['Independent check'],mission});
  const pkg=(id,result)=>JSON.stringify({...packetIdentity(o.state.tasks[id],o.state.tasks[o.state.tasks[id].rootId]),result});
  // Pause the supervisor so both reviews queue before a single resume event.
  o.pause('s','test');
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',{...workerResult(['t:c1','t:c2']),summary:'s'.repeat(600),remaining:'r'.repeat(300),proposedNext:'n'.repeat(300)}));
  markSent(o,'second');
  o.operatorPacket('second',pkg('second',workerResult(['second:c1'])));
  o.resume('s');
  const q=o.supervisorQueues().s;
  assert.equal(q.current.rootId,'second');
  assert.equal(q.held.length,1);
  assert.equal(q.held[0].rootId,'t');
  assert.equal(q.held[0].reason,'mission-instruction-too-long');
  const first=o.state.tasks[q.held[0].unitId];
  assert.equal(first.prepared,null);
  assert.equal(first.attempts,0);
  assert.equal(o.state.tasks[q.current.unitId].status,'awaiting-operator');
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.supervisorQueues().s.current.rootId,'second');
  assert.equal(restored.supervisorQueues().s.held[0].rootId,'t');
  assert.equal(transport.sent.length,0);
});

test('owner supervisor defaults are versioned, scoped, persistent and never mutate active missions',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  const first=o.setSupervisorMissionDefaults('s',{objective:'Improve delivery',scope:'Booking only',instructions:'CORE first',authority:'Review and correct'},0);
  assert.equal(first.version,1);
  assert.equal(first.projectId,'p');
  assert.throws(()=>o.setSupervisorMissionDefaults('w',mission,0),/invalid-supervisor/);
  assert.throws(()=>o.setSupervisorMissionDefaults('s',mission,0),/supervisor-defaults-version-conflict/);
  assert.throws(()=>o.setSupervisorMissionDefaults('s',{objective:'x'},1),/mission-objective-and-scope-required/);
  const second=o.setSupervisorMissionDefaults('s',{...mission,instructions:'New priority'},1);
  assert.equal(second.version,2);
  assert.equal(o.state.tasks.t.mission.instructions,mission.instructions);
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.deepEqual(restored.state.agents.s.missionDefaults,second);
  assert.equal(restored.state.tasks.t.mission.instructions,mission.instructions);
  restored.addProject({id:'other'});
  restored.addAgent({id:'unused',role:'supervisor',projectId:'p',adapterId:'chrome-chatgpt'});
  restored.setSupervisorMissionDefaults('unused',mission,0);
  restored.updateAgent('unused',{projectId:'other'});
  assert.equal(restored.state.agents.unused.missionDefaults,undefined);
});


test('shared project memory reuses accepted work across agents without sharing other projects or unfinished work',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  const sendResult=(id,result)=>{
    markSent(o,id);
    const u=o.state.tasks[id];
    o.operatorPacket(id,JSON.stringify({...packetIdentity(u,o.state.tasks[u.rootId]),result}));
  };
  const complete=(id)=>{
    const root=o.state.tasks[id];
    sendResult(id,workerResult(root.criteria.map(c=>c.id)));
    const review=Object.values(o.state.tasks).find(t=>t.rootId===id&&t.kind==='review'&&t.status==='awaiting-operator');
    assert.ok(review);
    sendResult(review.id,{...reviewResult(),action:'COMPLETE'});
    assert.equal(o.rootStatus(id),'accepted');
  };
  complete('t');
  o.addProject({id:'foreign'});
  o.addAgent({id:'fw',role:'executor',projectId:'foreign',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'fs',role:'supervisor',projectId:'foreign',adapterId:'chrome-chatgpt'});
  o.setAgentSupervisor('fw','fs');
  o.createTask({id:'foreign-task',projectId:'foreign',executorId:'fw',title:'FOREIGN_SECRET_FIXTURE',criteria:['foreign evidence'],mission});
  complete('foreign-task');
  o.addAgent({id:'w2',role:'executor',projectId:'p',adapterId:'chrome-chatgpt'});
  o.setAgentSupervisor('w2','s');
  o.createTask({id:'unfinished',projectId:'p',executorId:'w',title:'UNFINISHED_FIXTURE',criteria:['not yet verified'],mission});
  o.createTask({id:'followup',projectId:'p',executorId:'w2',title:'Integration',criteria:['New integration check'],dependsOn:['t'],mission});
  const prepared=o.state.tasks.followup.prepared;
  assert.match(prepared,/Shared project memory/);
  assert.match(prepared,/"rootId":"t","relation":"dependency"/);
  assert.match(prepared,/Price verified/);
  assert.match(prepared,/"independentlyVerified":false/);
  assert.doesNotMatch(prepared,/FOREIGN_SECRET_FIXTURE|UNFINISHED_FIXTURE/);
  assert.ok(prepared.length<=4000);
  assert.equal(o.state.tasks.followup.criteria[0].state,'open');
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.state.tasks.followup.prepared,prepared);
  assert.equal(transport.sent.length,0);
});


test('repeating rejected claims with equivalent evidence stops across rounds and restart',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  const report={...workerResult(['t:c1']),refs:{repos:['owner/repo'],files:['b.js','a.js'],branches:[],commits:['abc123'],prs:[]}};
  markSent(o,'t');
  o.operatorPacket('t',packet(o,'t',report));
  let review=pending(o,'review');markSent(o,review.id);
  o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework',['t:c1']),action:'VERIFY'}));
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  const next=pending(restored,'work');markSent(restored,next.id);
  restored.operatorPacket(next.id,packet(restored,next.id,{...report,summary:'  Price implemented;  capacity needs more work. ',refs:{...report.refs,files:['a.js','b.js']}}));
  review=pending(restored,'review');markSent(restored,review.id);
  restored.operatorPacket(review.id,packet(restored,review.id,{...reviewResult('rework',['t:c1']),action:'VERIFY'}));
  assert.equal(restored.rootStatus('t'),'blocked');
  assert.equal(restored.state.tasks.t.lastSupervisorDecision.action,'STOP_LOOP');
  assert.equal(restored.state.tasks.t.lastSupervisorDecision.requestedAction,'VERIFY');
  assert.equal(pending(restored,'work'),undefined);
  assert.ok(restored.state.tasks.t.criteria.every(c=>c.state!=='verified'));
  assert.equal(transport.sent.length,0);
});

for(const change of ['commit','test']){
  test('same summary with changed '+change+' evidence does not stop a legitimate correction',()=>{
    const {o,transport}=setup();
    const report={...workerResult(),tests:[{name:'Price',result:'FAIL',note:'reported by worker'}]};
    markSent(o,'t');o.operatorPacket('t',packet(o,'t',report));
    let review=pending(o,'review');markSent(o,review.id);
    o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
    const next=pending(o,'work');markSent(o,next.id);
    const updated=change==='commit'?{...report,refs:{...report.refs,commits:['def456']}}:{...report,tests:[{name:'Price',result:'PASS',note:'reported by worker'}]};
    o.operatorPacket(next.id,packet(o,next.id,updated));
    review=pending(o,'review');markSent(o,review.id);
    o.operatorPacket(review.id,packet(o,review.id,{...reviewResult('rework'),action:'VERIFY'}));
    assert.equal(o.state.tasks.t.lastSupervisorDecision.action,'VERIFY');
    assert.ok(pending(o,'work'));
    assert.equal(transport.sent.length,0);
  });
}


test('one supervisor coordinates three workers with prerequisites and resource locks across an unknown outcome',async()=>{
  const store=new MemoryStore();
  const {o,transport}=setup(store);
  for(const id of ['w2','w3','w4']){
    o.addAgent({id,role:'executor',projectId:'p',adapterId:'chrome-chatgpt'});
    o.setAgentSupervisor(id,'s');
  }
  const create=(id,executorId,extra={})=>o.createTask({id,executorId,projectId:'p',title:id,criteria:['Check '+id],mission,...extra});
  create('writer','w2',{writes:['db:booking']});
  create('competing','w3',{writes:['db:booking']});
  create('dependent','w4',{dependsOn:['writer']});
  assert.equal(o.state.tasks.writer.status,'awaiting-operator');
  assert.equal(o.state.tasks.competing.status,'queued');
  assert.equal(o.state.tasks.competing.waitingOnResource,'db:booking');
  assert.equal(o.state.tasks.dependent.status,'queued');
  await o.beginOperatorSend('writer','w2');
  o.operatorSent('writer',{agentId:'w2',outcome:'unknown'});
  assert.equal(o.state.tasks.writer.status,'needs-review');
  assert.equal(o.state.tasks.competing.status,'queued');
  await o.flush();
  const restored=await Orchestrator.restore({store,transport});
  assert.equal(restored.state.tasks.competing.status,'queued');
  assert.equal(restored.state.tasks.writer.status,'needs-review');
  assert.equal(restored.resolveReview('writer','completed'),true);
  assert.equal(restored.state.tasks.competing.status,'queued');
  const submit=(id,result)=>{
    const u=restored.state.tasks[id];
    restored.operatorPacket(id,JSON.stringify({...packetIdentity(u,restored.state.tasks[u.rootId]),result}));
  };
  submit('writer',workerResult(['writer:c1']));
  assert.equal(restored.state.tasks.dependent.status,'queued');
  const review=Object.values(restored.state.tasks).find(t=>t.rootId==='writer'&&t.kind==='review'&&t.status==='awaiting-operator');
  assert.ok(review);markSent(restored,review.id);
  submit(review.id,{...reviewResult(),action:'COMPLETE'});
  assert.equal(restored.rootStatus('writer'),'accepted');
  assert.equal(restored.state.tasks.dependent.status,'awaiting-operator');
  assert.equal(restored.state.tasks.competing.status,'awaiting-operator');
  assert.equal(transport.sent.length,0);
});


test('supervisor inbox routes exact pending reports and rejects foreign assignments, stale packets and forged identity',()=>{
  const {o,transport}=setup();
  o.addAgent({id:'other-s',role:'supervisor',projectId:'p',adapterId:'chrome-chatgpt'});
  o.addProject({id:'foreign'});
  o.addAgent({id:'foreign-s',role:'supervisor',projectId:'foreign',adapterId:'chrome-chatgpt'});
  markSent(o,'t');
  const raw=packet(o,'t',workerResult(['t:c1','t:c2']));
  for(const id of ['other-s','foreign-s'])assert.throws(()=>o.supervisorInboxPacket(id,raw),/packet-outside-supervisor-inbox/);
  assert.throws(()=>o.supervisorInboxPacket('w',raw),/invalid-supervisor/);
  assert.throws(()=>o.supervisorInboxPacket('s',packet(o,'t',workerResult(['t:c1']),{agentId:'s'})),/packet-identity-mismatch/);
  assert.throws(()=>o.supervisorInboxPacket('s','invalid JSON'),/packet-invalid-json/);
  assert.equal(o.state.tasks.t.status,'awaiting-response');
  assert.deepEqual(o.supervisorInboxPacket('s',raw),{unitId:'t',rootId:'t',status:'completed'});
  assert.throws(()=>o.supervisorInboxPacket('s',raw),/not-awaiting-result/);
  const review=pending(o,'review');markSent(o,review.id);
  const decision=packet(o,review.id,{...reviewResult(),action:'COMPLETE'});
  assert.equal(o.supervisorInboxPacket('s',decision).rootId,'t');
  assert.equal(o.rootStatus('t'),'accepted');
  assert.equal(transport.sent.length,0);
});

test('inbox routing follows only the same mission and stops after a send or hold', () => {
  const {o}=setup();
  markSent(o,'t');
  o.supervisorInboxPacket('s',packet(o,'t',workerResult(['t:c1'])));
  const review = pending(o,'review');
  assert.equal(nextRelayStep(o.status(),'t','s')?.id,review.id);
  assert.equal(nextRelayStep(o.status(),'t','other'),null);
  const changed = o.status();
  changed.tasks[review.id].projectId='foreign';
  assert.equal(nextRelayStep(changed,'t','s'),null);
  markSent(o,review.id);
  assert.equal(nextRelayStep(o.status(),'t','s'),null);
  o.supervisorInboxPacket('s',packet(o,review.id,reviewResult('rework')));
  assert.equal(nextRelayStep(o.status(),'t','s')?.agentId,'w');
  const held=o.status();
  held.tasks.t.missionPaused=true;
  assert.equal(nextRelayStep(held,'t','s'),null);
});

test('inbox readiness only follows generation in the pending bound conversation', () => {
  const {o} = setup();
  markSent(o,'t');
  const agent = { id:'w', targetId:'chatgpt', connection:'connected', conversationId:'c1', tabId:3 };
  const ready = { status:'READY', tabId:3, conversationId:'c1', generation:4 };
  const busy = { ...ready, status:'NOT_READY', generating:true };
  const check = (prev, now) => completedInboxTurn(prev, now, agent, o.status());
  assert.deepEqual(check(busy,ready), { supervisorId:'s', unitId:'t' });
  assert.equal(check({...busy,generating:false},ready),null);
  assert.equal(check(ready,ready),null);
  assert.equal(check(busy,{...ready,generation:5}),null);
  assert.equal(check(busy,{...ready,conversationId:'c2'}),null);
  o.supervisorInboxPacket('s',packet(o,'t',workerResult(['t:c1'])));
  assert.equal(check(busy,ready),null);
});
