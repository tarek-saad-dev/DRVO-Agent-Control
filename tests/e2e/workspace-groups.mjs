// Load the built extension in an isolated browser. Synthetic registry only; no conversation is opened or sent to.
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
const version = JSON.parse(await readFile('manifest.json','utf8')).version;
const root = path.resolve('release','DRVO-Agent-Control-'+version);
const profile = await mkdtemp(path.join(tmpdir(),'drvo-group-test-'));
let context;
try {
  context = await chromium.launchPersistentContext(profile,{channel:'chromium',headless:true,args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`,'--host-resolver-rules=MAP * ~NOTFOUND']});
  await context.route(/^https?:\/\//, route=>route.abort());
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  assert.equal(id,'eonbilgoipcmbfneflamndjcbifckpmc');
  const fixture = [
    {id:'fixture-one',name:'Fixture One',project:'Default',targetId:'chatgpt',environment:'Test',conversationId:'00000000-0000-4000-8000-000000000001',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001',tabId:null,connection:'unknown',review:null},
    {id:'fixture-two',name:'Fixture Two',project:'Cut Salon',targetId:'chatgpt',environment:'Test',conversationId:'00000000-0000-4000-8000-000000000002',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002',tabId:null,connection:'unknown',review:null},
    {id:'fixture-three',name:'Fixture Three',project:'cut salon',targetId:'chatgpt',environment:'Test',conversationId:'00000000-0000-4000-8000-000000000003',conversationUrl:'https://chatgpt.com/c/00000000-0000-4000-8000-000000000003',tabId:null,connection:'unknown',review:null}
  ];
  // Populate the disposable profile before the UI reads its initial storage snapshot.
  // This avoids racing load() with a storage-change notification.
  await worker.evaluate(async agents=>{ await chrome.storage.local.set({agents, settings:{liveEnabled:false,selectedAgentId:'fixture-one'},autoContinue:{'fixture-one':{enabled:false,prompt:'fixture',maxCycles:7}}}); },fixture);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/src/ui/sidepanel.html?view=workspace`);
  await page.waitForSelector('[data-testid=version]');
  const card = page.locator('[data-agent-id="fixture-one"][data-testid="agent"]');
  await card.waitFor();
  await card.locator('[data-testid=edit-agent-group]').click();
  await page.locator('[data-testid=agent-group-input]').fill('cut SALON');
  await page.locator('[data-testid=agent-group-save]').click();
  await page.waitForFunction(()=>!document.getElementById('agent-group-dialog').open);
  await page.waitForFunction(()=>document.querySelectorAll('#agent-list > .group-h').length===1);
  const stored=await page.evaluate(()=>chrome.storage.local.get(['agents','settings','autoContinue']));
  const a=stored.agents.find(a=>a.id==='fixture-one');
  assert.equal(a.workspaceProject,'cut SALON');
  for(const k of ['id','name','project','conversationId','conversationUrl','environment','review'])assert.deepEqual(a[k],fixture[0][k]);
  assert.equal(stored.settings.liveEnabled,false);
  assert.equal(stored.autoContinue['fixture-one'].maxCycles,7);
  await page.reload();
  await card.waitFor();
  await page.locator('#agent-list > .group-h').waitFor();
  assert.equal(await page.locator('#agent-list > .group-h').count(),1);
  await card.locator('[data-testid=edit-agent-group]').click();
  await page.locator('[data-testid=agent-group-input]').fill('New group');
  await page.locator('[data-testid=agent-group-cancel]').click();
  assert.equal(await page.evaluate(async()=> (await chrome.storage.local.get('agents')).agents.find(a=>a.id==='fixture-one').workspaceProject),'cut SALON');
  await card.locator('[data-testid=edit-agent-group]').click();
  await page.locator('[data-testid=agent-group-input]').fill('Opal Poolside');
  await page.locator('[data-testid=agent-group-save]').click();
  await page.waitForFunction(()=>!document.getElementById('agent-group-dialog').open);
  await page.waitForFunction(()=>[...document.querySelectorAll('#agent-list > .group-h')].some(x=>x.textContent==='Opal Poolside'));
  console.log('PASS packaged workspace group edit, case-insensitive grouping, persistence, cancellation and unchanged project/binding/settings');
} finally { await context?.close(); await rm(profile,{recursive:true,force:true}); }
