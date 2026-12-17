import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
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

const {mkdtemp,rm,mkdir,writeFile,readFile}=require('node:fs/promises');const {tmpdir}=require('node:os');const path=require('node:path');
const {localUpdateCenter,resolveExtensionRoot,useCachedUpdateStatus,verifiedExtensionInstallation}=require('../../backend/dist/update-center.js');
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

const EXTENSION_ID='eonbilgoipcmbfneflamndjcbifckpmc';
async function installedFixture(root,version,deployedAt){
  const installed=path.join(root,'installed');
  const files={'manifest.json':JSON.stringify({manifest_version:3,name:'DRVO',version}),'src/build-info.js':"export const CHANNEL = 'release';\n"};
  const record={format:'drvo-deploy/1',version,extensionId:EXTENSION_ID,channel:'release',deployedAt,previousVersion:'0.9.0',source:'release/DRVO-Agent-Control-'+version,files:{}};
  for(const [name,content] of Object.entries(files)){
    const target=path.join(installed,name);
    await mkdir(path.dirname(target),{recursive:true});
    await writeFile(target,content);
    record.files[name]=createHash('sha256').update(Buffer.from(content)).digest('hex');
  }
  await writeFile(path.join(installed,'deploy.json'),JSON.stringify(record));
}
test('external Chrome installation resolves outside the backend source root',async()=>{
  const source=await mkdtemp(path.join(tmpdir(),'drvo-source-'));
  const external=await mkdtemp(path.join(tmpdir(),'drvo-external-'));
  const chrome=await mkdtemp(path.join(tmpdir(),'drvo-chrome-'));
  try{
    await installedFixture(external,'0.6.15','2026-12-16T20:32:54.856Z');
    assert.equal(await verifiedExtensionInstallation(source),null);
    assert.equal((await verifiedExtensionInstallation(external)).version,'0.6.15');
    const profile=path.join(chrome,'Profile 5');
    await mkdir(profile,{recursive:true});
    await writeFile(path.join(profile,'Secure Preferences'),JSON.stringify({extensions:{settings:{[EXTENSION_ID]:{path:path.join(external,'installed')}}}}));
    assert.equal(await resolveExtensionRoot({sourceRoot:source,env:{},chromeUserData:chrome}),external);
    assert.equal(await resolveExtensionRoot({sourceRoot:source,env:{DRVO_EXTENSION_ROOT:external},chromeUserData:chrome}),external);
    await writeFile(path.join(external,'installed','src','build-info.js'),'tampered');
    assert.equal(await resolveExtensionRoot({sourceRoot:source,env:{},chromeUserData:chrome}),source,'unverified profile path is not used');
    await installedFixture(source,'0.6.14','2026-12-15T20:32:54.856Z');
    assert.equal(await resolveExtensionRoot({sourceRoot:source,env:{},chromeUserData:chrome}),source);
  }finally{
    await rm(source,{recursive:true,force:true});
    await rm(external,{recursive:true,force:true});
    await rm(chrome,{recursive:true,force:true});
  }
});
test('local update center passes the separate extension root to the existing updater',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'drvo-root-pass-'));
  const source=path.join(dir,'source'),external=path.join(dir,'external'),data=path.join(dir,'data');
  const observed=path.join(dir,'observed.json'),fake=path.join(dir,'fake-updater.cjs');
  await mkdir(source,{recursive:true});await mkdir(external,{recursive:true});await mkdir(data,{recursive:true});
  await writeFile(fake,`const fs=require('fs');fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({sourceRoot:process.env.DRVO_SOURCE_ROOT,extensionRoot:process.env.DRVO_EXTENSION_ROOT}));console.log(JSON.stringify({latest:'v1.0.0',components:[{id:'extension',installed:'0.9.0',available:'1.0.0',update:true,rollback:true}]}));`);
  const old={source:process.env.DRVO_SOURCE_ROOT,entry:process.env.DRVO_UPDATER_ENTRY,root:process.env.DRVO_EXTENSION_ROOT};
  try{
    process.env.DRVO_SOURCE_ROOT=source;process.env.DRVO_UPDATER_ENTRY=fake;delete process.env.DRVO_EXTENSION_ROOT;
    const center=localUpdateCenter(data,1,{extensionRoot:external});
    const notice=await center.extensionNotice(true);
    assert.equal(notice.extension.installed,'0.9.0');
    assert.equal(notice.extension.available,'1.0.0');
    assert.deepEqual(JSON.parse(await readFile(observed,'utf8')),{sourceRoot:source,extensionRoot:external});
  }finally{
    for(const [key,value] of [['DRVO_SOURCE_ROOT',old.source],['DRVO_UPDATER_ENTRY',old.entry],['DRVO_EXTENSION_ROOT',old.root]]){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    await rm(dir,{recursive:true,force:true});
  }
});
