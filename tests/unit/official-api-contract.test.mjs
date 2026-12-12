import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOfficialApiRequest, readOfficialApiPacket } from '../../src/adapters/official-api-contract.js';
import { packetIdentity } from '../../src/orchestrator/supervision-packet.js';

const root={id:'t',projectId:'p',mission:{version:1},criteria:[{id:'t:c1',text:'Verify'}]};
const work={id:'t',rootId:'t',projectId:'p',agentId:'w',round:0,kind:'work',checklist:[{text:'Verify'}],prepared:'Owner scope and packet identity'};
const review={...work,id:'r',agentId:'s',kind:'review',reviewCriteria:['t:c1']};
const worker={summary:'Verified',claimed:['t:c1'],refs:{repos:[],files:[],branches:[],commits:[],prs:[]},tests:[],remaining:'',proposedNext:'Review'};
const decision={action:'COMPLETE',verdict:'approved',notes:'Reviewed',reworkCriteria:[],evidence:'Fixture only'};
const response=(u,result)=>({status:'completed',output:[{type:'reasoning'},{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify({...packetIdentity(u,root),result})}]}]});

test('official API request is offline, bounded, strict and scoped to one mission identity',()=>{
  const req=buildOfficialApiRequest({unit:work,root,model:'configured-model',maxOutputTokens:1024});
  assert.equal(req.input,work.prepared);
  assert.equal(req.store,false);
  assert.equal(req.stream,false);
  assert.equal(req.truncation,'disabled');
  assert.equal(req.max_output_tokens,1024);
  assert.equal(req.text.format.strict,true);
  assert.deepEqual(req.text.format.schema.properties.projectId.enum,['p']);
  assert.deepEqual(req.text.format.schema.properties.result.properties.claimed.items.enum,['t:c1']);
  assert.equal(req.text.format.schema.additionalProperties,false);
  assert.equal('tools' in req,false);
  assert.equal('conversation' in req,false);
  for(const patch of [{maxOutputTokens:0},{maxOutputTokens:4097},{model:''},{unit:{...work,projectId:'other'}},{unit:{...work,prepared:'x'.repeat(4001)}}])assert.throws(()=>buildOfficialApiRequest({unit:work,root,model:'configured-model',maxOutputTokens:1024,...patch}),/api-/);
});
test('official API packet uses the existing validation for worker and supervisor',()=>{
  assert.deepEqual(readOfficialApiPacket(response(work,worker),work,root).result,worker);
  assert.deepEqual(readOfficialApiPacket(response(review,decision),review,root).result,decision);
  assert.throws(()=>readOfficialApiPacket(response(work,{...worker,claimed:['foreign']}),work,root),/packet-invalid-criteria/);
  assert.throws(()=>readOfficialApiPacket(response(work,worker),review,root),/packet-identity-mismatch/);
  assert.throws(()=>readOfficialApiPacket(response(review,{...decision,verdict:'rework'}),review,root),/packet-action-verdict-mismatch/);
});
test('official API refusal, incomplete and ambiguous output cannot become a task result',()=>{
  const valid=response(work,worker);
  for(const status of ['incomplete','failed','queued','in_progress','cancelled']) assert.throws(()=>readOfficialApiPacket({...valid,status},work,root),/api-response-not-complete/);
  assert.throws(()=>readOfficialApiPacket({...valid,output:[...valid.output,{type:'function_call'}]},work,root),/api-output-ambiguous/);
  assert.throws(()=>readOfficialApiPacket({...valid,output:[...valid.output,valid.output[1]]},work,root),/api-output-ambiguous/);
  assert.throws(()=>readOfficialApiPacket({...valid,output:[{...valid.output[1],content:[{type:'refusal',refusal:'Fixture'}]}]},work,root),/api-response-refused/);
  const {action,...legacy}=decision;
  assert.throws(()=>readOfficialApiPacket(response(review,legacy),review,root),/api-supervisor-action-required/);
});
