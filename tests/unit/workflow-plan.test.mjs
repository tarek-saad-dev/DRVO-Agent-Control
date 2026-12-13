import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMissionPlan} from '../../src/orchestrator/work-model.js';
import {Orchestrator,MemoryStore} from '../../src/orchestrator/orchestrator.js';
import {SimulatedTransport} from '../../src/orchestrator/sim-transport.js';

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
