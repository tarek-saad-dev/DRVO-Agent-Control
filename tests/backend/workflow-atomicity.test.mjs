import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function fixture(failQueue = false, failClose = false) {
  const state = { plans: [], requests: [] };
  const scalar=()=>null;
  const db = { T: { str:scalar, text:scalar, id:scalar, big:scalar, int:scalar },
    cut:(s,n)=>s==null?null:String(s).slice(0,n),
    async inTx(pool,fn) {
      assert.equal(pool,state);
      const tx=structuredClone(state);
      const result=await fn(tx);
      Object.assign(state,tx);return result;
    },
    async q(target,sql,args) {
      if(sql.includes('SELECT Name, Objective'))return [{Name:'P'}];
      if(sql.includes('SELECT AgentId AS id'))return [{id:'a',name:'Manager',role:'project-manager'}];
      if(sql.includes('SELECT TOP 40 Title'))return [];
      if(sql.includes('SELECT AgentId FROM core.Agents'))return [{AgentId:'a'}];
      if(sql.includes('SELECT ProjectId FROM core.Projects WITH')) { assert.notEqual(target,state);return [{ProjectId:'p'}]; }
      if(sql.includes('SELECT TOP 1 RequestId FROM work.ExecutionRequests')) { assert.notEqual(target,state);return target.requests.filter(x=>x.prompt===args.pr[1]&&x.status==='prepared'); }
      if(sql.includes('INSERT ai.Plans')) { assert.notEqual(target,state);target.plans.push({planId:1,projectId:'p',status:'awaiting-reply',planJson:'{}'});return [{PlanId:1}]; }
      if(sql.includes('INSERT work.ExecutionRequests')) { assert.notEqual(target,state);if(failQueue)throw Error('queue-failed');target.requests.push({prompt:args.p[1],status:'prepared'});return [{RequestId:1}]; }
      if(sql.includes('SELECT PlanId AS planId'))return target.plans;
      if(sql.includes('UPDATE ai.Plans SET PlanJson')){assert.notEqual(target,state);target.plans[0].status='draft';return [{PlanId:1}];}
      if(sql.includes('UPDATE work.ExecutionRequests SET Status')){assert.notEqual(target,state);if(failClose)throw Error('close-failed');target.requests[0].status='result-recorded';return [];}
      throw Error('Unexpected SQL: '+sql);
    }
  };
  const modules={'./db':db,'./manage':{Bad:Error},'./tasks':{},'./collab':{}};
  const exports={};
  runInNewContext(readFileSync(new URL('../../backend/dist/ai.js',import.meta.url),'utf8'),{exports,require(name){assert.ok(modules[name],name);return modules[name];}});
  const body={projectId:'p',agentId:'a',goal:'Deliver the first release'};
  return {state,prepare:()=>exports.planProject(state,body),ingest:()=>exports.ingestReply(state,{kind:'plan',id:1,reply:JSON.stringify({milestones:[],tasks:[{key:'a',title:'Build',criteria:['Pass test']}]})})};
}
test('plan and prepared request commit together and exact duplicate is refused',async()=>{
  const f=fixture();
  await f.prepare();
  assert.equal(f.state.plans.length,1);
  assert.equal(f.state.requests.length,1);
  await assert.rejects(f.prepare(),/request-already-prepared/);
  assert.equal(f.state.plans.length,1);
  const failed=fixture(true);
  await assert.rejects(failed.prepare(),/queue-failed/);
  assert.equal(failed.state.plans.length,0);
  assert.equal(failed.state.requests.length,0);
});
test('manual reply and queue closure are atomic',async()=>{
  const f=fixture();
  await f.prepare();await f.ingest();
  assert.equal(f.state.plans[0].status,'draft');
  assert.equal(f.state.requests[0].status,'result-recorded');
  const failed=fixture(false,true);
  await failed.prepare();
  await assert.rejects(failed.ingest(),/close-failed/);
  assert.equal(failed.state.plans[0].status,'awaiting-reply');
  assert.equal(failed.state.requests[0].status,'prepared');
});
