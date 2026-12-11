// Packaged extension UI only. Fresh Chrome profile, no real GitHub, SQL, conversations or sends.
import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const version=JSON.parse(await readFile('manifest.json','utf8')).version;
const root=path.resolve('release','DRVO-Agent-Control-'+version);
const profile=await mkdtemp(path.join(tmpdir(),'drvo-inline-update-'));
let context;
try{
 context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:true,args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`,'--host-resolver-rules=MAP * ~NOTFOUND']});
 await context.route(/^https?:\/\//,r=>r.abort());
 const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
 const id=new URL(worker.url()).host;
 assert.equal(id,'eonbilgoipcmbfneflamndjcbifckpmc');
 const page=await context.newPage();
 await page.goto('chrome-extension://'+id+'/src/ui/sidepanel.html?view=workspace');
 const initial=context.pages().length;
 await page.locator('#approved-update-button').click();
 await page.locator('#inline-update-dialog[open]').waitFor();
 assert.equal(context.pages().length,initial,'no external page opened');
 assert.equal(await page.locator('#inline-update-install').isDisabled(),true);
 assert.equal(await page.locator('#inline-update-reload').isDisabled(),true);
 await page.locator('#inline-update-close').click();
 await page.locator('#inline-update-nav').click();
 await page.locator('#inline-update-dialog[open]').waitFor();
 assert.equal(context.pages().length,initial);
 await page.locator('#inline-update-close').click();
 console.log('PASS packaged in-window Update Center, both entry points and offline-safe actions');
}finally{await context?.close();await rm(profile,{recursive:true,force:true});}
