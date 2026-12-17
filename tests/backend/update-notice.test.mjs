import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {allowed}=require('../../backend/dist/auth.js');
test('paired extension update notice allows only fixed extension job and never general installation or signing',()=>{
  assert.equal(allowed('ext','GET','/updates/extension'),true);
  for(const p of ['/updates','/manage/update/apply','/manage/update/automatic','/manage/release/receive','/updates/extension/install']) {
    assert.equal(allowed('ext','GET',p),false,p);
    assert.equal(allowed('ext','POST',p),false,p);
  }
  assert.equal(allowed('ext','POST','/updates/extension'),false);
  assert.equal(allowed('ext','GET','/updates/extension/job'),true);
  assert.equal(allowed('ext','POST','/updates/extension/job'),true);
  assert.equal(allowed('ui','POST','/manage/update/apply'),true);
});

const {extensionUpdateJobs}=require('../../backend/dist/update-center.js');
test('one extension job at a time, strict input, duplicate receipt not replayed',async()=>{
  let release,calls=[];
  const jobs=extensionUpdateJobs(async cmd=>{calls.push(cmd);await new Promise(r=>release=r);});
  const id='00000000-0000-4000-8000-000000000001',body={id,command:'install',chromeIdle:true};
  for(const invalid of [{...body,chromeIdle:false},{...body,component:'windows-backend'},{...body,command:'sign'}])assert.throws(()=>jobs.start(invalid),/invalid-extension-update/);
  assert.equal(jobs.start(body).state,'running');assert.equal(jobs.start(body).state,'running');
  assert.throws(()=>jobs.start({...body,id:'00000000-0000-4000-8000-000000000002'}),/update-busy/);
  await new Promise(r=>setImmediate(r));assert.deepEqual(calls,['install']);release();
  await new Promise(r=>setImmediate(r));assert.equal(jobs.status().state,'done');assert.equal(jobs.start(body).state,'done');assert.deepEqual(calls,['install']);
});
test('failed job never automatically retries',async()=>{
  let count=0;const jobs=extensionUpdateJobs(async()=>{count++;throw Error('fixture');});
  const b={id:'00000000-0000-4000-8000-000000000003',command:'rollback',chromeIdle:true};
  jobs.start(b);await new Promise(r=>setImmediate(r));assert.equal(jobs.status().state,'failed');jobs.start(b);assert.equal(count,1);
});

const {mkdtemp,rm}=require('node:fs/promises');const {tmpdir}=require('node:os');const path=require('node:path');
const {localUpdateCenter,useCachedUpdateStatus}=require('../../backend/dist/update-center.js');
test('automatic update selection accepts the Windows backend and rejects unknown components',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'drvo-auto-'));
  try{
    const center=localUpdateCenter(dir,1);
    assert.deepEqual(await center.setAutomatic(['windows-backend','windows-bridge','workspace']),{ok:true});
    await assert.rejects(center.setAutomatic(['extension']),/invalid-automatic-update-selection/);
    await assert.rejects(center.setAutomatic(['vps-backend']),/invalid-automatic-update-selection/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('shared discovery cache is short and explicit refresh is rate bounded',()=>{
  assert.equal(useCachedUpdateStatus(44_999,false),true);
  assert.equal(useCachedUpdateStatus(45_000,false),false);
  assert.equal(useCachedUpdateStatus(9_999,true),true);
  assert.equal(useCachedUpdateStatus(10_000,true),false);
  assert.equal(useCachedUpdateStatus(-1,false),false);
});
