import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeSimulatedApiStep } from '../../src/adapters/official-api-step.js';
import { createApiBudget, restoreApiBudget } from '../../src/adapters/official-api-budget.js';
import { packetIdentity } from '../../src/orchestrator/supervision-packet.js';

const root={id:'t',projectId:'p',mission:{version:1},criteria:[{id:'t:c1',text:'Verify'}]};
const unit={id:'t',rootId:'t',projectId:'p',agentId:'w',round:0,kind:'work',checklist:[{text:'Verify'}],prepared:'Verify within scope'};
const result={summary:'Fixture',claimed:['t:c1'],refs:{repos:[],files:[],branches:[],commits:[],prs:[]},tests:[],remaining:'',proposedNext:'Review'};
const valid={status:'completed',usage:{input_tokens:500,output_tokens:100},output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify({...packetIdentity(unit,root),result})}]}]};
function fixture(){
  const history=[];let sends=0;
  const args={unit,root,model:'fixture',maxOutputTokens:512,inputLimit:1500,budget:createApiBudget({maxRequests:2,maxInputTokens:4000,maxOutputTokens:1024}),saveBudget:async b=>history.push(JSON.parse(JSON.stringify(b))),transport:{simulated:true,request:async()=>{sends++;assert.equal(history.at(-1)?.requests[0]?.status,'reserved');return valid;}}};
  return {args,history,count:()=>sends};
}
test('simulated API step persists reservation before request and usage before validated result',async()=>{
  const f=fixture(),out=await executeSimulatedApiStep(f.args);
  assert.equal(f.count(),1);
  assert.equal(f.history.length,2);
  assert.equal(f.history[1].requests[0].status,'settled');
  assert.equal(out.status,'recordable');
  assert.deepEqual(out.packet.result,result);
  await assert.rejects(()=>executeSimulatedApiStep({...f.args,budget:out.budget}),/api-budget-duplicate/);
  assert.equal(f.count(),1);
});
test('API step refuses non-simulation and failed initial checkpoint without any request',async()=>{
  const f=fixture();
  await assert.rejects(()=>executeSimulatedApiStep({...f.args,transport:{...f.args.transport,simulated:false}}),/api-simulation-only/);
  await assert.rejects(()=>executeSimulatedApiStep({...f.args,saveBudget:async()=>{throw Error('disk');}}),/disk/);
  assert.equal(f.count(),0);
});
test('unknown and invalid responses hold the budget and expose no recordable result',async()=>{
  for(const request of [async()=>{throw Error('network');},async()=>({...valid,status:'incomplete'}),async()=>({...valid,usage:null}),async()=>({...valid,usage:{input_tokens:2000,output_tokens:100}})]){
    const f=fixture(),out=await executeSimulatedApiStep({...f.args,transport:{simulated:true,request}});
    assert.equal(out.status,'held');
    assert.equal(out.packet,null);
    assert.equal(f.history.at(-1).held,true);
    await assert.rejects(()=>executeSimulatedApiStep({...f.args,budget:restoreApiBudget(out.budget)}),/api-budget-held/);
    assert.equal(f.count(),0);
  }
});
test('failed final checkpoint exposes no result and leaves a restart-safe outstanding reservation',async()=>{
  const f=fixture();
  await assert.rejects(()=>executeSimulatedApiStep({...f.args,saveBudget:async b=>{if(f.history.length)throw Error('disk');f.history.push(JSON.parse(JSON.stringify(b)));}}),/disk/);
  assert.equal(f.count(),1);
  const restored=restoreApiBudget(f.history[0]);
  assert.equal(restored.held,true);
  assert.equal(restored.requests[0].status,'unknown');
});
