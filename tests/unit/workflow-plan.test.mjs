import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMissionPlan} from '../../src/orchestrator/work-model.js';
import {Orchestrator,MemoryStore} from '../../src/orchestrator/orchestrator.js';
import {SimulatedTransport} from '../../src/orchestrator/sim-transport.js';
import {packetIdentity} from '../../src/orchestrator/supervision-packet.js';

const step=(key,after=[])=>({key,title:'Step '+key,criteria:['Verify '+key],after});
test('bounded supervisor plan rejects missing, duplicate and cyclic dependencies atomically',()=>{
  const valid=[step('a'),step('b',['a'])];
  assert.deepEqual(validateMissionPlan(valid).map(s=>s.key),['a','b']);
  for(const p of [[],Array.from({length:13},(_,i)=>step('s'+i)),[step('a'),step('a')],[step('a',['missing'])],[step('a',['b']),step('b',['a'])],[{key:'a',title:'A',criteria:[]}],[step('a',['a'])]])assert.throws(()=>validateMissionPlan(p),/mission-plan-/);
});
const mission={objective:'Improve treasury',scope:'Review treasury logic only',outOfScope:'Production writes',instructions:'Core first; essential checks',authority:'Plan and review evidence'};
function setup(transport,store){
  const o=new Orchestrator({transport,store,limits:{maxConcurrent:1,maxDispatches:12}});
  o.addProject({id:'p',name:'Workflow fixture'});
  o.addAgent({id:'s',role:'supervisor',projectId:'p'});
  o.addAgent({id:'w',role:'executor',projectId:'p'});
  o.setAgentSupervisor('w','s');
  return o;
}
test('supervisor plans, one worker executes, supervisor reviews, checkpoint prevents replay (simulation only)',async()=>{
  const tr=new SimulatedTransport({s:{plan:()=> 'SUBTASK a: Review logic | Verify a\nSUBTASK b: Verify fix | Verify b | after: a',review:()=> 'APPROVED'},w:{extra:()=> 'TEST essential: PASS'}});
  const store=new MemoryStore(),o=setup(tr,store);
  const input={id:'workflow',projectId:'p',title:'Treasury',executorId:'w',mission,plan:true};
  assert.equal(o.createTask(input).accepted,true);
  assert.equal(o.createTask(input).accepted,false);
  assert.equal(o.status().tasks['workflow#plan'].agentId,'s');
  assert.equal(o.status().tasks.workflow.children.length,0);
  o.start();const s=await o.idle();
  assert.equal(s.rootStatus.workflow,'accepted');
  assert.equal(s.progress.projects.p.percent,100);
  assert.deepEqual(tr.sent.map(x=>x.agentId),['s','w','s','w','s']);
  assert.equal(new Set(tr.sent.map(x=>x.taskId)).size,5);
  await o.flush();
  const next=new SimulatedTransport(),restored=await Orchestrator.restore({transport:next,store});
  restored.resume();await restored.idle();
  assert.equal(next.sent.length,0);
  assert.equal(restored.status().rootStatus.workflow,'accepted');
});
test('invalid supervisor plan never creates or sends worker steps',async()=>{
  const tr=new SimulatedTransport({s:{plan:()=> 'SUBTASK a: A | Verify a | after: missing'}});
  const o=setup(tr,new MemoryStore());
  o.createTask({id:'invalid',projectId:'p',title:'Invalid',executorId:'w',mission,plan:true});
  o.start();const s=await o.idle();
  assert.equal(s.tasks['invalid#plan'].status,'failed');
  assert.deepEqual(s.tasks.invalid.children,[]);
  assert.deepEqual(tr.sent.map(x=>x.agentId),['s']);
  assert.equal(s.rootStatus.invalid,'blocked');
  assert.match(s.nextActions.invalid.text,/Planning did not complete/);
});

test('group hold persists, prevents dispatch after restore, preserves independent child hold',async()=>{
  const store=new MemoryStore(),tr=new SimulatedTransport(),o=setup(tr,store);
  o.createTask({id:'wf',projectId:'p',title:'Workflow',executorId:'w',mission,subtasks:[step('a'),step('b',['a'])]});
  o.setMissionPaused('wf/a',true);
  o.setMissionPaused('wf',true);
  o.addProject({id:'q',name:'Independent'});
  o.addAgent({id:'other',projectId:'q'});
  o.createTask({id:'other-task',projectId:'q',title:'Other',executorId:'other',criteria:['Done']});
  o.start();await o.idle();
  assert.equal(o.rootStatus('wf'),'paused');
  // Unsupervised work completes the execution, but its claimed criterion
  // still requires independent verification; do not weaken the evidence gate.
  assert.equal(o.state.tasks['other-task'].status,'completed');
  assert.equal(o.state.tasks['other-task'].criteria[0].state,'claimed');
  assert.deepEqual(tr.sent.map(x=>x.agentId),['other']);
  await o.flush();
  const next=new SimulatedTransport(),restored=await Orchestrator.restore({store,transport:next});
  restored.resume();await restored.idle();
  assert.equal(restored.rootStatus('wf'),'paused');
  assert.equal(next.sent.length,0);
  restored.setMissionPaused('wf',false);
  assert.equal(restored.state.tasks['wf/a'].missionPaused,true);
  restored.setMissionPaused('wf/a',false);
  await restored.idle();
  assert.equal(restored.rootStatus('wf'),'accepted');
  assert.deepEqual(next.sent.map(x=>x.agentId),['w','s','w','s']);
});
test('live plan and children inherit workflow pause; response remains recordable without a new send',async()=>{
  const o=new Orchestrator({transport:new SimulatedTransport()});
  o.addProject({id:'p'});
  o.addAgent({id:'w',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'s',projectId:'p',role:'supervisor',adapterId:'chrome-chatgpt'});
  o.createTask({id:'wf',projectId:'p',title:'Workflow',executorId:'w',supervisorId:'s',mission,plan:true});
  const plan=o.state.tasks['wf#plan'];
  assert.equal(plan.status,'awaiting-operator');
  o.setMissionPaused('wf',true);assert.equal(plan.status,'queued');
  assert.equal(o.missionHold(plan.id),true);
  o.setMissionPaused('wf',false);assert.equal(plan.status,'awaiting-operator');
  await o.beginOperatorSend(plan.id,'s');
  o.setMissionPaused('wf',true);
  o.operatorSent(plan.id,{agentId:'s',outcome:'verified'});
  assert.equal(o.nextAction('wf').record,true);
  o.operatorResult(plan.id,{subtasks:[step('a')]});
  assert.equal(o.state.tasks['wf/a'].status,'queued');
  assert.equal(o.missionHold('wf/a'),true);
  o.setMissionPaused('wf',false);
  assert.equal(o.state.tasks['wf/a'].status,'awaiting-operator');
  o.cancelTask('wf');
  assert.equal(o.rootStatus('wf'),'cancelled');
  assert.equal(o.state.tasks['wf/a'].status,'cancelled');
});

test('new workflow uses one identity-bound plan packet; rejects wrong, malformed and duplicate results',async()=>{
  const o=new Orchestrator({transport:new SimulatedTransport()});
  o.addProject({id:'p'});
  o.addAgent({id:'w',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'s',projectId:'p',role:'supervisor',adapterId:'chrome-chatgpt'});
  o.createTask({id:'wf-packet',projectId:'p',title:'Workflow',executorId:'w',supervisorId:'s',mission,plan:true});
  const plan=o.state.tasks['wf-packet#plan'],root=o.state.tasks['wf-packet'];
  assert.match(plan.prepared,/supervisor-plan/);
  await o.beginOperatorSend(plan.id,'s');o.operatorSent(plan.id,{agentId:'s',outcome:'verified'});
  const packet={...packetIdentity(plan,root),result:{subtasks:[{...step('a'),writes:[],needsContracts:[]}]}};
  assert.throws(()=>o.operatorResult(plan.id,packet.result),/mission-packet-required/);
  assert.throws(()=>o.operatorPacket(plan.id,JSON.stringify({...packet,agentId:'w'})),/packet-identity-mismatch/);
  assert.throws(()=>o.operatorPacket(plan.id,JSON.stringify({...packet,result:{subtasks:[{...packet.result.subtasks[0],after:['missing']}]}})),/mission-plan-unknown-dependency/);
  assert.deepEqual(root.children,[]);
  const imported=o.supervisorInboxPacket('s',JSON.stringify(packet));
  assert.equal(imported.unitId,plan.id);
  assert.deepEqual(root.children,['wf-packet/a']);
  assert.throws(()=>o.operatorPacket(plan.id,JSON.stringify(packet)),/not-awaiting-result/);
});

test('unknown supervisor plan is an explicit recovery action after interruption, never a new send',async()=>{
  const store=new MemoryStore(),o=new Orchestrator({transport:new SimulatedTransport(),store});
  o.addProject({id:'p'});
  o.addAgent({id:'w',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'s',projectId:'p',role:'supervisor',adapterId:'chrome-chatgpt'});
  o.createTask({id:'wf-unknown',projectId:'p',title:'Workflow',executorId:'w',supervisorId:'s',mission,plan:true});
  const id='wf-unknown#plan';
  await o.beginOperatorSend(id,'s');
  await o.flush();
  const tr=new SimulatedTransport(),restored=await Orchestrator.restore({store,transport:tr});
  const next=restored.nextAction('wf-unknown');
  assert.equal(restored.state.tasks[id].status,'needs-review');
  assert.equal(next.actor,'operator');
  assert.equal(next.unitId,id);
  assert.match(next.text,/unknown outcome/);
  assert.equal(next.prepared,undefined);
  assert.deepEqual(restored.state.tasks['wf-unknown'].children,[]);
  assert.equal(tr.sent.length,0);
  restored.setMissionPaused('wf-unknown',true);
  assert.equal(restored.nextAction('wf-unknown').actor,'operator');
  assert.match(restored.nextAction('wf-unknown').text,/unknown outcome/);
});

test('ready sibling instruction takes priority over an independently paused child',()=>{
  const o=new Orchestrator({transport:new SimulatedTransport()});
  o.addProject({id:'p'});
  o.addAgent({id:'w',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
  o.addAgent({id:'s',projectId:'p',role:'supervisor',adapterId:'chrome-chatgpt'});
  o.createTask({id:'wf-siblings',projectId:'p',title:'Workflow',executorId:'w',supervisorId:'s',mission,subtasks:[step('a'),step('b')]});
  o.setMissionPaused('wf-siblings/a',true);
  const next=o.nextAction('wf-siblings');
  assert.equal(o.state.tasks['wf-siblings/b'].status,'awaiting-operator');
  assert.equal(next.unitId,'wf-siblings/b');
  assert.equal(next.prepared,true);
  assert.equal(o.state.tasks['wf-siblings/a'].missionPaused,true);
});

test('stopped supervisor plan can be reconciled without creating worker steps or resending',async()=>{
 const tr=new SimulatedTransport(),o=new Orchestrator({transport:tr});
 o.addProject({id:'p'});
 o.addAgent({id:'w',projectId:'p',role:'executor',adapterId:'chrome-chatgpt'});
 o.addAgent({id:'s',projectId:'p',role:'supervisor',adapterId:'chrome-chatgpt'});
 o.createTask({id:'wf-stop',projectId:'p',title:'Workflow',executorId:'w',supervisorId:'s',mission,plan:true});
 const root=o.state.tasks['wf-stop'],u=o.state.tasks['wf-stop#plan'];
 await o.beginOperatorSend(u.id,'s');
 o.operatorSent(u.id,{agentId:'s',outcome:'unknown'});
 o.cancelTask(root.id);
 assert.equal(o.resolveReview(u.id,'completed'),true);
 assert.equal(u.status,'awaiting-response');
 const raw=JSON.stringify({...packetIdentity(u,root),result:{subtasks:[{...step('a'),writes:[],needsContracts:[]}]}});
 o.operatorPacket(u.id,raw);
 assert.equal(u.status,'completed');
 assert.equal(o.rootStatus(root.id),'cancelled');
 assert.deepEqual(root.children,[]);
 assert.equal(tr.sent.length,0);
});
