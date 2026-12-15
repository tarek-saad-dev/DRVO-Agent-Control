// Test the exact built UI in a temporary copy against a local fixture. No real GitHub,
// SQL, conversation, publisher key, or production files are involved.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm,cp,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const version=JSON.parse(await readFile('manifest.json','utf8')).version;
const next=version.split('.').map(Number); next[2]++; const nextVersion=next.join('.');
const built=path.resolve('release','DRVO-Agent-Control-'+version);
const temp=await mkdtemp(path.join(tmpdir(),'drvo-inline-update-'));
const root=path.join(temp,'extension'),profile=path.join(temp,'profile');
let context,server;
const automatic=process.env.DRVO_TEST_AUTOMATIC_UPDATE==='1';
let paired=false, job={state:'idle'}, requests=0, staged=false;
const token='fixture-token-'.padEnd(40,'x');
async function diskRecord(target,previous){
 const m=JSON.parse(await readFile(path.join(root,'manifest.json'),'utf8'));m.version=target;
 await writeFile(path.join(root,'manifest.json'),JSON.stringify(m));
 const files={};
 async function walk(dir,prefix=''){
  for(const entry of await readdir(dir,{withFileTypes:true})){
   const rel=prefix+entry.name,p=path.join(dir,entry.name);
   if(entry.isDirectory())await walk(p,rel+'/');
   else if(rel!=='deploy.json')files[rel]=createHash('sha256').update(await readFile(p)).digest('hex');
  }
 }
 await walk(root);
 await writeFile(path.join(root,'deploy.json'),JSON.stringify({version:target,previousVersion:previous,extensionId:'eonbilgoipcmbfneflamndjcbifckpmc',files}));
}
try{
 await cp(built,root,{recursive:true}); await diskRecord(version,null);
 server=createServer(async(req,res)=>{
  const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Access-Control-Allow-Origin':'chrome-extension://eonbilgoipcmbfneflamndjcbifckpmc','Access-Control-Allow-Headers':'Content-Type,X-DRVO-Token','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Private-Network':'true'});res.end(JSON.stringify(value));};
  if(req.method==='OPTIONS')return send(204,{});
  if(!paired||req.headers['x-drvo-token']!==token)return send(403,{error:'fixture-unpaired'});
  if(req.url==='/updates/extension'||req.url==='/updates/extension?refresh=1')return send(200,{latest:'v'+nextVersion,extension:{installed:staged?nextVersion:version,available:nextVersion,update:!staged,rollback:staged}});
  if(req.url==='/updates/extension/job'&&req.method==='GET')return send(200,job);
  if(req.url==='/updates/extension/job'&&req.method==='POST'){
   let body='';for await(const part of req)body+=part;
   const b=JSON.parse(body);assert.equal(b.command,'install');assert.equal(b.chromeIdle,true);requests++;
   job={id:b.id,command:b.command,state:'running'};return send(202,job);
  }
  if(req.url==='/sync')return send(200,{results:[]});
  return send(404,{error:'fixture-only'});
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(47321,'127.0.0.1',resolve);});
 context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:true,args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 await context.route(/^https?:\/\//,r=>new URL(r.request().url()).origin==='http://127.0.0.1:47321'?r.continue():r.abort());
 const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
 const id=new URL(worker.url()).host;
 assert.equal(id,'eonbilgoipcmbfneflamndjcbifckpmc');
 // Keep a non-extension page open so the browser has a live window when Chrome
 // destroys extension pages during reload.
 const anchor=await context.newPage();
 // Reproduce the supported unpacked-install setting of the operator's Chrome.
 // Only this disposable profile is modified; no browser security flags disabled.
 await anchor.goto('chrome://extensions/');
 const devMode=anchor.locator('extensions-manager extensions-toolbar #devMode');
 await devMode.waitFor({state:'visible'});
 if(await devMode.getAttribute('aria-pressed')!=='true' && await devMode.getAttribute('aria-checked')!=='true') {
   const checked=await devMode.evaluate(e=>Boolean(e.checked));
   if(!checked) await devMode.click();
 }
 await anchor.waitForFunction(()=>{
   const t=document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar')?.shadowRoot?.querySelector('#devMode');
   return t?.checked===true || t?.getAttribute('aria-pressed')==='true' || t?.getAttribute('aria-checked')==='true';
 });
 console.log('PASS disposable Chrome Developer mode enabled');
 await anchor.goto('about:blank');
 const page=await context.newPage();
 await page.goto('chrome-extension://'+id+'/src/ui/sidepanel.html?view=workspace');
 const initial=context.pages().length;
 if(!automatic){
 await page.locator('#approved-update-button').click();
 await page.locator('#inline-update-dialog[open]').waitFor();
 assert.equal(context.pages().length,initial,'no external page opened');
 await page.waitForFunction(()=>document.querySelector('#inline-update-status').textContent.includes('unavailable'));
 assert.equal(await page.locator('#inline-update-install').isDisabled(),true);
 assert.equal(await page.locator('#inline-update-reload').isDisabled(),true);
 await page.locator('#inline-update-close').click();
 paired=true;
 await page.evaluate(async token=>{await chrome.storage.local.set({backendToken:token,fixturePreservation:'keep',automaticExtensionUpdate:false});},token);
 await page.locator('#inline-update-nav').click();
 await page.locator('#inline-update-dialog[open]').waitFor();
 await page.waitForFunction(()=>!document.querySelector('#inline-update-install').disabled);
 assert.equal(context.pages().length,initial);
 assert.equal(await page.locator('#approved-update-button').textContent(),'Update v'+nextVersion,'dialog refresh immediately synchronizes Agents header');
 await page.locator('#inline-update-install').click();
 await page.waitForFunction(()=>document.querySelector('#inline-update-status').textContent.includes('Downloading and verifying'));
 assert.equal(requests,1);
 const blocked=await page.evaluate(()=>chrome.runtime.sendMessage({type:'setSettings',patch:{liveEnabled:false}}));
 assert.equal(blocked.ok,false,'maintenance rejects controller mutation while staging');
 assert.equal(await page.locator('#inline-update-reload').isDisabled(),true);
 await diskRecord(nextVersion,version);staged=true;job.state='done';
 await page.waitForFunction(()=>!document.querySelector('#inline-update-reload').disabled,{},{timeout:30000});
 assert.equal(requests,1);
 assert.equal(await page.locator('#inline-update-install').isDisabled(),true);
 // Explicit restart in the disposable profile. No live Chrome profile is touched.
 await page.locator('#inline-update-reload').click().catch(()=>{});
 }else{
  // No Install or Reload clicks. Reuse the same fixture and real browser event path.
  paired=true;
  await page.evaluate(async token=>{await chrome.storage.local.set({backendToken:token,fixturePreservation:'keep',automaticExtensionUpdate:true});},token);
  await page.close();
  // A tab navigation is an ordinary browser event, not an updater invocation.
  // The production throttle is left intact; the fixture advances only via events.
  for(let i=0;i<14&&!requests;i++){
   await anchor.goto('about:blank#automatic-start-'+i);
   await new Promise(r=>setTimeout(r,5500));
  }
  assert.equal(requests,1,'automatic install triggered without clicking Update');
  assert.equal(job.state,'running');
  const hold=await worker.evaluate(async()=> (await chrome.storage.local.get('inlineUpdateHold')).inlineUpdateHold);
  assert.equal(hold?.automaticTarget,nextVersion);
  await diskRecord(nextVersion,version);staged=true;job.state='done';
  // Wake the existing event-driven worker to observe completed local installation.
  // A new manifest must become active without calling reload from the test.
  for(let i=0;i<6;i++){
   await anchor.goto('about:blank#automatic-finish-'+i);
   await new Promise(r=>setTimeout(r,5500));
   try {const current=context.serviceWorkers()[0];if(current&&await current.evaluate(()=>chrome.runtime.getManifest().version)===nextVersion)break;}catch{}
  }
 }
 let verified=false,last=null;
 // Reload may close the old UI and leave the new service worker asleep. Reopen it
 // exactly as an operator would; do not call chrome.runtime.reload again.
 let reopened=null;
 await new Promise(r=>setTimeout(r,1000));
 for(let i=0;i<30;i++){
  try{
   if(!reopened||reopened.isClosed())reopened=await context.newPage();
   await reopened.goto('chrome-extension://'+id+'/src/ui/sidepanel.html?view=workspace',{timeout:2000});
   last=await reopened.evaluate(async()=>({version:chrome.runtime.getManifest().version,stored:(await chrome.storage.local.get('fixturePreservation')).fixturePreservation,health:(await chrome.storage.local.get('deployHealth')).deployHealth}));
   if(last?.version===nextVersion&&last.stored==='keep'){
    await reopened.waitForFunction(async()=> (await chrome.storage.local.get('deployHealth')).deployHealth?.ok===true,{},{timeout:5000}).catch(()=>{});
    last=await reopened.evaluate(async()=>({version:chrome.runtime.getManifest().version,stored:(await chrome.storage.local.get('fixturePreservation')).fixturePreservation,health:(await chrome.storage.local.get('deployHealth')).deployHealth}));
    if(last.health?.ok===true){verified=true;break;}
   }
  }catch(e){last={error:String(e.message).slice(0,250),anchorClosed:anchor.isClosed(),pageClosed:page.isClosed(),browserConnected:context.browser()?.isConnected()??null};}
  await new Promise(r=>setTimeout(r,500));
 }
 assert.equal(verified,true,'reloaded fixture version and persisted storage health: '+JSON.stringify(last));
 assert.equal(requests,1,'one install for this version');
 console.log(automatic?'PASS automatic packaged update: no install/reload clicks, one verified job, new version and retained storage':'PASS packaged in-window update: offline refusal, fixed job, maintenance hold, verified restart and storage preservation');
}finally{await context?.close();if(server)await new Promise(r=>server.close(r));await rm(temp,{recursive:true,force:true});}
