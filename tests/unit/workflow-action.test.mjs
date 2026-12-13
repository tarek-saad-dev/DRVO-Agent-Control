import test from 'node:test';
import assert from 'node:assert/strict';
import {workflowAction} from '../../src/lib/workflow-action.js';
function fixture(){
 const root={id:'wf',projectId:'p'},u={id:'plan',rootId:'wf',agentId:'s',projectId:'p',status:'awaiting-operator',prepared:'Plan'};
 return {root,state:{run:'idle',tasks:{wf:root,plan:u},projects:{p:{id:'p'}},agents:{s:{session:'active',availability:{ok:true}}},rootStatus:{wf:'planning'},nextActions:{wf:{unitId:'plan',text:'Send plan'}}}};
}
test('workflow action exposes scoped pause and preserves existing send gate',()=>{
 const {state,root}=fixture();
 assert.equal(workflowAction(state,root).kind,'send');
 state.run='paused';assert.equal(workflowAction(state,root).kind,'global');
 state.run='idle';state.projects.p.paused=true;assert.equal(workflowAction(state,root).kind,'project');
 state.projects.p.paused=false;root.missionPaused=true;assert.equal(workflowAction(state,root).kind,'mission');
 root.missionPaused=false;state.agents.s.session='paused';assert.equal(workflowAction(state,root).kind,'details');
});
test('already-sent response remains recordable while paused; unknown never offers send',()=>{
 const {state,root}=fixture();state.run='paused';state.tasks.plan.status='awaiting-response';state.nextActions.wf.record=true;
 assert.equal(workflowAction(state,root).kind,'record');
 state.tasks.plan.status='needs-review';assert.equal(workflowAction(state,root).kind,'recover');
 state.rootStatus.wf='cancelled';assert.equal(workflowAction(state,root).kind,'recover');
 state.tasks.plan.status='failed';assert.equal(workflowAction(state,root).kind,'done');
});
test('closed eligible chat can be reopened without triggering a send',()=>{
 const {state,root}=fixture();state.tasks.plan.status='queued';state.agents.s.availability={ok:false,reason:'tab-closed'};
 assert.equal(workflowAction(state,root).kind,'open');
 state.tasks.plan.waitingOn=['dep'];assert.equal(workflowAction(state,root).kind,'details');
});

test('paused workflow with no ready unit offers scoped resume',()=>{
 const {state,root}=fixture();root.missionPaused=true;state.nextActions.wf={resumeMission:true};
 assert.deepEqual(workflowAction(state,root),{kind:'mission',taskId:'wf',text:'This workflow is paused.'});
});

test('independent child hold exposes the child resume action instead of resuming the group',()=>{
  const {state,root}=fixture();
  root.children=['child'];
  state.tasks.child={id:'child',title:'Review',missionPaused:true};
  state.nextActions.wf={resumeMission:true};
  state.nextActions.child={resumeMission:true};
  assert.deepEqual(workflowAction(state,root),{kind:'mission',taskId:'child',text:'A workflow step is paused: Review'});
});

test('stopped workflow retains its own outstanding result and excludes unrelated tasks',()=>{
 const {state,root}=fixture();
 root.children=['child'];
 state.rootStatus.wf='cancelled';state.nextActions.wf={text:'Cancelled'};
 state.tasks.plan.status='cancelled';
 state.tasks.result={id:'result',rootId:'child',agentId:'w',status:'awaiting-response'};
 state.tasks.unrelated={id:'unrelated',rootId:'other',agentId:'x',status:'needs-review'};
 assert.equal(workflowAction(state,root).kind,'record');
 assert.equal(workflowAction(state,root).unitId,'result');
 state.tasks.result.status='needs-review';
 assert.equal(workflowAction(state,root).kind,'recover');
 state.tasks.result.status='completed';
 assert.equal(workflowAction(state,root).kind,'done');
});
