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
  // Exercise the new supervisor configuration in the packaged UI, without opening any conversation.
  const request = (type, payload = {}) => page.evaluate(([type, payload]) => chrome.runtime.sendMessage({ type, ...payload }), [type, payload]);
  const project = await request('createProject', { name: 'Supervisor fixture' });
  assert.equal(project.ok, true, JSON.stringify(project));
  const projectId = project.data.id;
  const supervisorCard = page.locator('[data-agent-id="fixture-two"][data-testid="agent"]');
  const assign = async (target, role) => {
    await target.locator('[data-testid=configure-supervisor]').click();
    await page.selectOption('[data-testid=supervisor-project]', projectId);
    await page.selectOption('[data-testid=supervisor-role]', role);
    await page.click('[data-testid=dlg-ok]');
    await target.locator('[data-testid=supervisor-summary]').waitFor();
  };
  await assign(supervisorCard, 'supervisor');
  await assign(card, 'executor');
  await card.locator('[data-testid=configure-supervisor]').click();
  await page.selectOption('[data-testid=supervisor-picker]', 'fixture-two');
  await page.click('[data-testid=dlg-ok]');
  await page.waitForFunction(() => document.querySelector('[data-agent-id="fixture-one"] [data-testid=supervisor-summary]')?.textContent.includes('Fixture Two'));
  await page.waitForFunction(() => document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-summary]')?.textContent.includes('1 linked worker'));
  const task = await request('createTask', { projectId, title: 'Fixture goal', executorId: 'fixture-one', criteria: ['verified evidence'] });
  assert.equal(task.ok, true, JSON.stringify(task));
  let snapshot = (await request('orchStatus')).data;
  assert.equal(snapshot.tasks[task.data.id].supervisorId, 'fixture-two');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('[data-agent-id="fixture-one"] [data-testid=supervisor-summary]')?.textContent.includes('Fixture Two'));
  snapshot = (await request('orchStatus')).data;
  assert.equal(snapshot.agents['fixture-one'].defaultSupervisorId, 'fixture-two');
  assert.equal((await page.evaluate(() => chrome.storage.local.get('settings'))).settings.liveEnabled, false);
  console.log('PASS packaged supervisor role assignment, default linking, task inheritance, reload and live sends remain disabled');
  // Primary Agents mission control, synthetic profile, no live sends.
  await card.locator('[data-testid=new-mission]').click();
  for (const [key,value] of Object.entries({title:'Supervisor UI mission',objective:'Verify booking totals',scope:'Booking totals only',outOfScope:'Infrastructure',instructions:'Keep scope fixed',authority:'Review and request corrections',criteria:'Total is correct\nCapacity is correct'})) {
    await page.locator('[data-testid=mission-field-'+key+']').fill(value);
  }
  await page.click('[data-testid=dlg-ok]');
  const mission=card.locator('[data-testid=supervision-mission]');
  await mission.waitFor();
  assert.match(await mission.textContent(),/Verify booking totals/);
  assert.match(await mission.locator('[data-testid=mission-progress]').textContent(),/0 \/ 2 criteria verified/);
  await supervisorCard.locator('[data-testid=supervision-mission]').waitFor();
  snapshot=(await request('orchStatus')).data;
  const missionRoot=Object.values(snapshot.tasks).find(t=>t.title==='Supervisor UI mission'&&t.id===t.rootId);
  assert.ok(missionRoot);assert.equal(missionRoot.supervisorId,'fixture-two');assert.equal(missionRoot.mission.scope,'Booking totals only');
  // Presentation fixture: exercise bounded review queue rendering without sending to any chat.
  const queueCard=supervisorCard.locator('[data-testid=supervisor-review-queue]');
  await queueCard.waitFor();
  assert.match(await queueCard.textContent(),/No outstanding review/);
  const synthetic={...snapshot,supervisorQueues:{'fixture-two':{
    current:{unitId:'review-current',rootId:missionRoot.id,workerId:'fixture-one',title:'Current fixture',round:1,status:'awaiting-response'},
    waiting:[{unitId:'review-next',rootId:'fixture-next',workerId:'fixture-one',title:'Waiting fixture',round:2,status:'queued'}],
    held:[{unitId:'review-held',rootId:'fixture-held',workerId:'fixture-one',title:'Held fixture',round:1,status:'queued',reason:'Mission paused'}]
  }}};
  await page.evaluate(s=>chrome.storage.session.set({orchestrator:s}),synthetic);
  await page.waitForFunction(()=>document.querySelector('[data-testid=supervisor-queue-count]')?.textContent==='1 current · 1 waiting · 1 held');
  assert.match(await queueCard.textContent(),/Current fixture/);
  assert.match(await queueCard.textContent(),/Waiting fixture/);
  assert.match(await queueCard.textContent(),/Mission paused/);
  await page.evaluate(s=>chrome.storage.session.set({orchestrator:s}),snapshot);
  await page.waitForFunction(()=>document.querySelector('[data-testid=supervisor-queue-count]')?.textContent==='0 current · 0 waiting · 0 held');
  console.log('PASS packaged supervisor queue presentation fixture (no sends, engine tested separately)');

  for (const agentId of ['fixture-one','fixture-two']) {
    const start=await request('acStart',{agentId});
    assert.equal(start.ok,false);
    assert.match(start.error,/active supervised mission/);
    const resume=await request('acResume',{agentId});
    assert.equal(resume.ok,false);
    assert.match(resume.error,/active supervised mission/);
  }

  await page.reload();
  await mission.waitFor();
  await mission.locator('[data-testid=mission-pause-toggle]').click();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-progress]')?.textContent.includes('paused'));
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=mission-pause-toggle]')?.textContent==='Resume mission');
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-pause-toggle]')?.textContent==='Resume mission');
  await supervisorCard.locator('[data-testid=mission-pause-toggle]').click();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-pause-toggle]')?.textContent==='Pause mission');
  snapshot=(await request('orchStatus')).data;
  assert.equal(snapshot.tasks[missionRoot.id].missionPaused,false);
  console.log('PASS mission pause/resume persisted and shared in Agents cards');
  await mission.locator('[data-testid=mission-cancel]').click();
  await page.click('[data-testid=dlg-cancel]');
  await mission.waitFor();
  await mission.locator('[data-testid=mission-cancel]').click();
  await page.click('[data-testid=dlg-ok]');
  await mission.waitFor({state:'detached'});
  snapshot=(await request('orchStatus')).data;
  assert.equal(snapshot.tasks[missionRoot.id].cancelled,true);
  assert.equal((await page.evaluate(()=>chrome.storage.local.get('settings'))).settings.liveEnabled,false);
  console.log('PASS packaged primary Agents mission creation, shared progress, reload and explicit cancellation without sends');


} finally { await context?.close(); await rm(profile,{recursive:true,force:true}); }
