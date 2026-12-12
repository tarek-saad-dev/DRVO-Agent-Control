import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProjectChatBinding as validate,onboardingPrompt } from '../../src/lib/project-onboarding.js';
const url=(key,id)=>'https://chatgpt.com/g/g-p-'+key.repeat(32)+'-fixture/c/00000000-0000-4000-8000-0000000000'+id;
const projects={p:{id:'p',name:'P'},q:{id:'q',name:'Q'}};
const sv={id:'s',targetId:'chatgpt',conversationUrl:url('a',11)},worker={id:'w',targetId:'chatgpt',conversationUrl:url('a',12)};
const base={registry:[sv,worker],projects,agents:{},projectId:'p',role:'supervisor',url:sv.conversationUrl};
const managed={s:{id:'s',projectId:'p',role:'supervisor'}};
test('empty project can bind supervisor without existing registration or worker',()=>{
  assert.equal(validate({...base,registry:[]}).registeredId,null);
  assert.equal(validate(base).registeredId,'s');
});
test('workers require a distinct same-project supervisor',()=>{
  assert.throws(()=>validate({...base,role:'executor',url:worker.conversationUrl}),/supervisor first/);
  assert.equal(validate({...base,agents:managed,role:'executor',url:worker.conversationUrl}).supervisorId,'s');
  assert.throws(()=>validate({...base,agents:managed,role:'executor',url:url('b',13)}),/same visible/);
  assert.throws(()=>validate({...base,agents:managed,role:'executor'}),/different assignment/);
  assert.throws(()=>validate({...base,agents:managed,url:worker.conversationUrl}),/already has a supervisor/);
});
test('refuse plain chat, reassignment, duplicate project mapping and incompatible team',()=>{
  assert.throws(()=>validate({...base,url:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000011'}),/saved conversation/);
  assert.throws(()=>validate({...base,agents:{s:{...managed.s,projectId:'q'}}}),/different assignment/);
  assert.throws(()=>validate({...base,agents:{w:{id:'w',projectId:'q',role:'executor'}}}),/already connected/);
  assert.throws(()=>validate({...base,agents:{x:{id:'x',projectId:'p',role:'executor'}}}),/same visible/);
});
test('partial worker linking is resumable but cannot overwrite another supervisor',()=>{
  const agents={...managed,w:{id:'w',projectId:'p',role:'executor'}};
  assert.equal(validate({...base,agents,role:'executor',url:worker.conversationUrl}).alreadyAssigned,true);
  assert.throws(()=>validate({...base,agents:{...agents,w:{...agents.w,defaultSupervisorId:'other'}},role:'executor',url:worker.conversationUrl}),/different supervisor/);
});
test('manual startup text supports supervisor-only planning',()=>{
  const text=onboardingPrompt({project:'Cashier',name:'Supervisor',goal:'Improve UX',role:'supervisor'});
  assert.match(text,/Improve UX/);assert.match(text,/Suggest the smallest useful team/);
  assert.match(onboardingPrompt({project:'Cashier',name:'QA',role:'executor'}),/assigned scope/);
});
