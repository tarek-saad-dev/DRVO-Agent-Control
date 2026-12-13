import test from 'node:test';
import assert from 'node:assert/strict';
import {workflowCandidates,buildWorkflowSpec} from '../../src/lib/workflow-setup.js';
const url=(k,i)=>'https://chatgpt.com/g/g-p-'+k.repeat(32)+'-fixture/c/00000000-0000-4000-8000-0000000000'+i;
const registry=[{id:'s',name:'Supervisor',targetId:'chatgpt',conversationUrl:url('a',11),tabId:null},{id:'w',name:'Worker',targetId:'chatgpt',conversationUrl:url('a',12),tabId:null}];
const state={projects:{p:{id:'p'},q:{id:'q'}},agents:{s:{id:'s',role:'supervisor',projectId:'p',adapterId:'chrome-chatgpt'},w:{id:'w',role:'executor',projectId:'p',adapterId:'chrome-chatgpt'}}};
const input={registry,state,projectId:'p',supervisor:'s',worker:'w',title:'Treasury',goal:'Review treasury',strategy:'fast'};
test('closed registered chats can prepare a supervisor-first group, not automatic live execution',()=>{
  assert.equal(workflowCandidates(registry,state,'p','supervisor').length,1);
  const spec=buildWorkflowSpec(input);
  assert.equal(spec.plan,true);assert.equal(spec.supervisorId,'s');assert.equal(spec.executorId,'w');assert.equal(spec.automatic,false);
  assert.match(spec.mission.instructions,/Core first/);
  assert.equal(buildWorkflowSpec({...input,worker:registry[1].conversationUrl}).executorId,'w');
});
test('reject wrong roles, mismatched projects and unregistered conversations',()=>{
  assert.throws(()=>buildWorkflowSpec({...input,worker:'s'}),/registered chat/);
  assert.throws(()=>buildWorkflowSpec({...input,worker:url('a',13)}),/registered chat/);
  assert.throws(()=>buildWorkflowSpec({...input,registry:[registry[0],{...registry[1],conversationUrl:url('b',12)}]}),/same ChatGPT Project/);
  assert.throws(()=>buildWorkflowSpec({...input,state:{...state,agents:{...state.agents,w:{...state.agents.w,projectId:'q'}}}}),/registered chat/);
  assert.throws(()=>buildWorkflowSpec({...input,goal:'x'.repeat(501)}),/500 characters/);
  assert.throws(()=>buildWorkflowSpec({...input,strategy:'invalid'}),/Invalid execution strategy/);
});
