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

function resultFixture({failReview=false,failDecision=false,status='needs-review',later=false}={}){
  const state={request:{Status:'sent',ResultSummary:null},events:[],taskStatus:status,analysisStatus:'proposed',reviews:[]};
  const scalar=()=>null;
  const db={T:{str:scalar,big:scalar,text:scalar,time:scalar},cut:(x,n)=>String(x).slice(0,n),
    async inTx(pool,fn){assert.equal(pool,state);const tx=structuredClone(state);const out=await fn(tx);Object.assign(state,tx);return out;},
    async q(tx,sql,args){assert.notEqual(tx,state);
      if(sql.includes('SELECT TOP 1 RequestId, TaskId'))return args.t[1]&&args.t[1]!=='t'?[]:[{RequestId:1,TaskId:'t'}];
      if(sql.includes('SELECT TaskId FROM work.Tasks'))return [{TaskId:'t'}];
      if(sql.includes('SELECT Status, ResultSummary'))return [tx.request];
      if(sql.includes('UPDATE work.ExecutionRequests SET ResultSummary')){tx.request={Status:'result-recorded',ResultSummary:args.s[1]};return [];}
      if(sql.includes('INSERT work.TaskEvents')){tx.events.push(args.m[1]);return [];}
      if(sql.includes('FROM ai.Analyses'))return [{analysisId:1,kind:'review',projectId:'p',taskId:'t',status:tx.analysisStatus,agentId:'s',createdAt:new Date(0),resultJson:JSON.stringify({verdict:'approve',reasons:['evidence'],nextAction:''})}];
      if(sql.includes('SELECT ProjectId, Status, AssignedAgentId'))return [{ProjectId:'p',Status:tx.taskStatus,AssignedAgentId:'a'}];
      if(sql.includes('SELECT TOP 1 ReviewId'))return later?[{ReviewId:2}]:[];
      if(sql.includes('UPDATE ai.Analyses SET Status')){if(failDecision)throw Error('decision-write-failed');tx.analysisStatus=args.s[1];return [];}
      throw Error('Unexpected SQL: '+sql);
    }
  };
  const modules={'./db':db,'./manage':{Bad:Error},'./tasks':{
    async setStatusInTx(tx,b){assert.notEqual(tx,state);if(failReview)throw Error('transition-failed');tx.taskStatus=b.status;},
    async reviewTaskInTx(tx,b){assert.notEqual(tx,state);assert.equal(b.reviewerId,'s');tx.reviews.push(b.decision);tx.taskStatus=b.decision;}
  },'./collab':{}};
  const exports={};
  runInNewContext(readFileSync(new URL('../../backend/dist/ai.js',import.meta.url),'utf8'),{exports,require(name){assert.ok(modules[name],name);return modules[name];}});
  return {state,record:(extra={})=>exports.recordResult(state,{requestId:1,taskId:'t',summary:'result',toReview:true,...extra}),decide:()=>exports.analysisDecide(state,{analysisId:1,accept:true})};
}
test('result, event and review transition commit together; retries do not overwrite results',async()=>{
  const f=resultFixture();
  await f.record();
  assert.equal(f.state.taskStatus,'needs-review');
  assert.equal(f.state.events.length,1);
  assert.equal((await f.record()).unchanged,true);
  await assert.rejects(f.record({summary:'other'}),/result-already-recorded/);
  await assert.rejects(f.record({taskId:'wrong'}),/no-sent-execution/);
  assert.equal(f.state.events.length,1);
  const bad=resultFixture({failReview:true});
  await assert.rejects(bad.record(),/transition-failed/);
  assert.equal(bad.state.request.Status,'sent');
  assert.equal(bad.state.events.length,0);
});
test('review decision and task update commit together; stale and duplicate approvals fail',async()=>{
  const f=resultFixture();
  await f.decide();
  assert.equal(f.state.analysisStatus,'accepted');
  assert.deepEqual(f.state.reviews,['approved']);
  await assert.rejects(f.decide(),/analysis-already-decided/);
  const bad=resultFixture({failDecision:true});
  await assert.rejects(bad.decide(),/decision-write-failed/);
  assert.equal(bad.state.analysisStatus,'proposed');
  assert.equal(bad.state.taskStatus,'needs-review');
  assert.deepEqual(bad.state.reviews,[]);
  await assert.rejects(resultFixture({later:true}).decide(),/review-proposal-stale/);
  await assert.rejects(resultFixture({status:'completed'}).decide(),/task-not-awaiting-review/);
});

function cancellationFixture({purpose='plan',status='prepared',parentStatus='awaiting-reply',failParent=false,race=false}={}){
  const state={request:{Status:status,Purpose:purpose,RefId:1},parentStatus};
  const scalar=()=>null;
  const db={T:{big:scalar,str:scalar},async inTx(pool,fn){assert.equal(pool,state);const tx=structuredClone(state);const out=await fn(tx);Object.assign(state,tx);return out;},
    async q(tx,sql,args){assert.notEqual(tx,state);
      if(sql.includes('SELECT Status, Purpose, RefId'))return [tx.request];
      if(sql.includes('SELECT Status FROM ai.')){assert.match(sql,/UPDLOCK/);return [{Status:tx.parentStatus}];}
      if(sql.includes('UPDATE work.ExecutionRequests')){
        if(race){tx.request.Status='sent';return [];}
        if(tx.request.Status!=='prepared')return [];
        tx.request.Status='cancelled';return [{RequestId:1}];
      }
      if(sql.includes('SELECT Status FROM work.ExecutionRequests'))return [tx.request];
      if(sql.includes('UPDATE ai.')){if(failParent)throw Error('parent-write-failed');tx.parentStatus=sql.includes("N'rejected'")?'rejected':'dismissed';return [];}
      throw Error('Unexpected SQL: '+sql);
    }};
  const source=readFileSync(new URL('../../backend/dist/tasks.js',import.meta.url),'utf8');
  const start=source.indexOf('async function cancelRequest('),end=source.indexOf('/** Called from sync',start);
  assert.ok(start>=0&&end>start);
  const ctx={db_1:db,manage_1:{Bad:Error}};
  runInNewContext(source.slice(start,end),ctx);
  return {state,cancel:()=>ctx.cancelRequest(state,{requestId:1})};
}
test('cancelling a prepared plan or analysis closes its awaiting parent atomically',async()=>{
  for(const purpose of ['plan','review','advice','extract']){
    const f=cancellationFixture({purpose});
    await f.cancel();
    assert.equal(f.state.request.Status,'cancelled');
    assert.equal(f.state.parentStatus,purpose==='plan'?'rejected':'dismissed');
    assert.equal((await f.cancel()).unchanged,true);
  }
  const failed=cancellationFixture({failParent:true});
  await assert.rejects(failed.cancel(),/parent-write-failed/);
  assert.equal(failed.state.request.Status,'prepared');
  assert.equal(failed.state.parentStatus,'awaiting-reply');
});
test('sent requests and concurrent sends cannot be cancelled; historical decisions remain unchanged',async()=>{
  for(const opts of [{status:'sent'},{race:true}]){
    const f=cancellationFixture(opts);
    await assert.rejects(f.cancel(),/request-not-cancellable/);
    assert.equal(f.state.parentStatus,'awaiting-reply');
  }
  const historical=cancellationFixture({parentStatus:'approved'});
  await historical.cancel();
  assert.equal(historical.state.parentStatus,'approved');
});

test('orchestrator SQL task projection retains mission, result and decision provenance without duplicating prompt text',()=>{
  const exports={};
  const modules={'node:crypto':{},'./tasks':{},'./db':{}};
  runInNewContext(readFileSync(new URL('../../backend/dist/sync.js',import.meta.url),'utf8'),{exports,require(name){assert.ok(Object.hasOwn(modules,name),name);return modules[name];}});
  const task={id:'review-1',rootId:'root',parentId:'work-1',round:1,mission:{version:1,objective:'Verify treasury'},
    planRecord:{source:'operator-recorded',unitId:'plan-1',auditOnly:true,subtasks:[{key:'a',title:'Verify',criteria:['Pass']}]},
    workerReport:{source:'operator-recorded',unitId:'work-1',round:1,summary:'Partial result',tests:[{name:'essential',result:'PASS'}]},
    supervisorDecision:{source:'operator-recorded',unitId:'review-1',action:'REWORK',evidence:'Evidence reviewed'},
    prepared:'large prompt',response:{text:'raw reply'},criteria:[{id:'criterion'}]};
  const data=JSON.parse(JSON.stringify(exports.orchestratorTaskData(task)));
  assert.deepEqual(data.mission,task.mission);
  assert.deepEqual(data.planRecord,task.planRecord);
  assert.deepEqual(data.workerReport,task.workerReport);
  assert.deepEqual(data.supervisorDecision,task.supervisorDecision);
  assert.equal(data.rootId,'root');assert.equal(data.round,1);assert.equal(data.parentId,'work-1');
  assert.equal(Object.hasOwn(data,'prepared'),false);assert.equal(Object.hasOwn(data,'response'),false);
  assert.deepEqual(JSON.parse(JSON.stringify(exports.orchestratorTaskData({round:0,requirements:'old task'}))),{round:0,requirements:'old task'});
});
