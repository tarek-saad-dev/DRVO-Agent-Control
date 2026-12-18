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

const {mkdtemp,rm,readFile,writeFile}=require('node:fs/promises');const {tmpdir}=require('node:os');const path=require('node:path');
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

test('manual extension installation waits for discovery without update-busy', async () => {
  await withUpdaterFixture(async (center, events) => {
    const results = await Promise.allSettled([
      center.check(true),
      center.apply({command:'install',component:'extension',chromeIdle:true}),
    ]);
    assert.deepEqual(results.map(r=>r.status), ['fulfilled','fulfilled']);
    assert.deepEqual((await readFile(events,'utf8')).trim().split('\n'), [
      'check:start','check:end','install:start','install:end',
    ]);
  });
});
test('failed update does not poison the next queued command', async () => {
  await withUpdaterFixture(async (center, events) => {
    const results = await Promise.allSettled([
      center.apply({command:'install',component:'workspace'}),
      center.apply({command:'install',component:'windows-bridge'}),
    ]);
    assert.equal(results[0].status,'rejected');
    assert.match(results[0].reason.message,/fixture-failure/);
    assert.equal(results[1].status,'fulfilled');
    assert.deepEqual((await readFile(events,'utf8')).trim().split('\n'), [
      'install:start','install:failed','install:start','install:end',
    ]);
  });
});
async function withUpdaterFixture(action) {
  const dir=await mkdtemp(path.join(tmpdir(),'drvo-update-queue-'));
  const script=path.join(dir,'updater.mjs'), events=path.join(dir,'events.txt');
  const keys=['DRVO_SOURCE_ROOT','DRVO_UPDATER_ENTRY','DRVO_UPDATE_CACHE'];
  const prior=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try {
    await writeFile(script, `import {appendFile} from 'node:fs/promises';
const command=process.argv[2], component=process.argv[3];
const events=${JSON.stringify(events)};
await appendFile(events, command+':start\\n');
await new Promise(r=>setTimeout(r,100));
if(component==='workspace') {
  await appendFile(events,command+':failed\\n');
  console.error('fixture-failure');process.exit(1);
}
await appendFile(events,command+':end\\n');
console.log(JSON.stringify({components:[],updated:[]}));`);
    process.env.DRVO_SOURCE_ROOT=dir;
    process.env.DRVO_UPDATER_ENTRY=script;
    process.env.DRVO_UPDATE_CACHE=path.join(dir,'cache');
    await action(localUpdateCenter(dir,1),events);
  } finally {
    for(const key of keys) {
      if(prior[key]===undefined) delete process.env[key];
      else process.env[key]=prior[key];
    }
    await rm(dir,{recursive:true,force:true});
  }
}
test('concurrent discovery requests share one updater invocation', async () => {
  await withUpdaterFixture(async (center, events) => {
    const first=center.check(true), second=center.check(true);
    assert.deepEqual(await first, await second);
    assert.equal((await readFile(events,'utf8')).trim(),'check:start\ncheck:end');
  });
});
test('queue is bounded and preserves order after saturation', async () => {
  await withUpdaterFixture(async (center, events) => {
    const jobs=Array.from({length:5},()=>center.apply({command:'install',component:'windows-bridge'}));
    const results=await Promise.allSettled(jobs);
    assert.deepEqual(results.map(r=>r.status),['fulfilled','fulfilled','fulfilled','fulfilled','rejected']);
    assert.match(results[4].reason.message,/update-queue-full/);
    assert.equal((await readFile(events,'utf8')).trim().split('\n').length,8);
  });
});
