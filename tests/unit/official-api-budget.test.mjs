import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiBudget, apiBudgetUsage, reserveApiRequest, settleApiRequest, restoreApiBudget } from '../../src/adapters/official-api-budget.js';

const fresh=()=>createApiBudget({maxRequests:2,maxOutputTokens:1024,maxInputTokens:4000});
const req=(id='t:1')=>({id,inputLimit:1500,outputLimit:512});

test('API ledger reserves bounded requests and settles actual usage without mutating prior checkpoints',()=>{
  const b=fresh(),r=reserveApiRequest(b,req());
  assert.equal(b.requests.length,0);
  assert.deepEqual(apiBudgetUsage(r),{requests:1,input:1500,output:512});
  assert.throws(()=>reserveApiRequest(r,req('t:2')),/api-budget-held/);
  const s=settleApiRequest(r,'t:1',{input_tokens:1200,output_tokens:400});
  assert.equal(r.requests[0].status,'reserved');
  assert.deepEqual(apiBudgetUsage(s),{requests:1,input:1200,output:400});
  assert.throws(()=>reserveApiRequest(s,req()),/api-budget-duplicate/);
  assert.throws(()=>reserveApiRequest(s,{...req('t:2'),outputLimit:700}),/api-budget-exhausted/);
  assert.throws(()=>reserveApiRequest(s,{...req('t:2'),inputLimit:3000}),/api-budget-exhausted/);
  const done=settleApiRequest(reserveApiRequest(s,req('t:2')),'t:2',{input_tokens:1000,output_tokens:400});
  assert.deepEqual(apiBudgetUsage(done),{requests:2,input:2200,output:800});
  assert.throws(()=>reserveApiRequest(done,req('t:3')),/api-budget-exhausted/);
  assert.throws(()=>settleApiRequest(done,'t:2',{input_tokens:0,output_tokens:0}),/api-reservation-not-pending/);
});
test('API budget restart and unknown usage preserve reservations and prevent another request',()=>{
  const r=reserveApiRequest(fresh(),req());
  for(const held of [restoreApiBudget(JSON.parse(JSON.stringify(r))),settleApiRequest(r,'t:1',null),settleApiRequest(r,'t:1',{input_tokens:-1,output_tokens:0})]){
    assert.equal(held.held,true);
    assert.equal(held.requests[0].status,'unknown');
    assert.deepEqual(apiBudgetUsage(held),apiBudgetUsage(r));
    assert.throws(()=>reserveApiRequest(held,req('t:2')),/api-budget-held/);
  }
});
test('API budget holds on actual token usage above reservation and rejects invalid caps',()=>{
  const r=reserveApiRequest(fresh(),req());
  for(const u of [{input_tokens:1501,output_tokens:400},{input_tokens:1200,output_tokens:513}]){
    const b=settleApiRequest(r,'t:1',u);
    assert.equal(b.held,true);
    assert.equal(b.requests[0].status,'settled');
    assert.deepEqual(apiBudgetUsage(b),{requests:1,input:u.input_tokens,output:u.output_tokens});
    assert.throws(()=>reserveApiRequest(restoreApiBudget(b),req('t:2')),/api-budget-held/);
  }
  assert.throws(()=>createApiBudget({maxRequests:101,maxOutputTokens:1024,maxInputTokens:4000}),/api-budget-invalid/);
  assert.throws(()=>reserveApiRequest(fresh(),{...req(),outputLimit:4097}),/api-reservation-invalid/);
  assert.throws(()=>restoreApiBudget({...fresh(),requests:[{id:'x'}]}),/api-budget-invalid/);
});
