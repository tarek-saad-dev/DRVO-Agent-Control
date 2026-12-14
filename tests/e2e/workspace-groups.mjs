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
  await page.locator('#workspace-advanced').click();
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
  await page.locator('#workspace-advanced').click();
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
  await page.locator('#workspace-advanced').click();
  await page.waitForFunction(() => document.querySelector('[data-agent-id="fixture-one"] [data-testid=supervisor-summary]')?.textContent.includes('Fixture Two'));
  snapshot = (await request('orchStatus')).data;
  assert.equal(snapshot.agents['fixture-one'].defaultSupervisorId, 'fixture-two');
  assert.equal((await page.evaluate(() => chrome.storage.local.get('settings'))).settings.liveEnabled, false);
  console.log('PASS packaged supervisor role assignment, default linking, task inheritance, reload and live sends remain disabled');
  // Owner configuration lives on the supervisor card and supplies new mission drafts only.
  await supervisorCard.locator('[data-testid=supervisor-mission-defaults]').click();
  for(const [key,value] of Object.entries({objective:'Default objective',scope:'Default scope',outOfScope:'Other projects',instructions:'CORE first',authority:'Review only'})) {
    await page.locator('[data-testid=supervisor-default-'+key+']').fill(value);
  }
  await page.click('[data-testid=dlg-ok]');
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-mission-defaults]')?.textContent.includes('v1'));
  await page.reload();
  await page.locator('#workspace-advanced').click();
  await supervisorCard.locator('[data-testid=supervisor-mission-defaults]').waitFor();
  // Primary Agents mission control, synthetic profile, no live sends.
  await card.locator('[data-testid=new-mission]').click();
  assert.equal(await page.locator('[data-testid=mission-field-objective]').inputValue(),'Default objective');
  assert.equal(await page.locator('[data-testid=mission-field-instructions]').inputValue(),'CORE first');
  for (const [key,value] of Object.entries({title:'Supervisor UI mission',objective:'Verify booking totals',scope:'Booking totals only',outOfScope:'Infrastructure',instructions:'Keep scope fixed',authority:'Review and request corrections',criteria:'Total is correct\nCapacity is correct'})) {
    await page.locator('[data-testid=mission-field-'+key+']').fill(value);
  }
  await page.locator('[data-testid=mission-field-writes]').fill('repo:booking\nrepo:booking\ndb:booking');
  await page.locator('[data-testid=mission-dependencies]').selectOption(task.data.id);
  await page.click('[data-testid=dlg-ok]');
  const mission=card.locator('[data-testid=supervision-mission]');
  await mission.waitFor();
  assert.match(await mission.textContent(),/Verify booking totals/);
  assert.match(await mission.locator('[data-testid=mission-progress]').textContent(),/0 \/ 2 criteria verified/);
  await supervisorCard.locator('[data-testid=supervision-mission]').waitFor();
  snapshot=(await request('orchStatus')).data;
  const missionRoot=Object.values(snapshot.tasks).find(t=>t.title==='Supervisor UI mission'&&t.id===t.rootId);
  assert.ok(missionRoot);assert.equal(missionRoot.supervisorId,'fixture-two');assert.equal(missionRoot.mission.scope,'Booking totals only');
  assert.deepEqual(missionRoot.writes,['repo:booking','db:booking']);
  assert.deepEqual(missionRoot.dependsOn,[task.data.id]);
  assert.ok(missionRoot.waitingOn.includes(task.data.id));
  await supervisorCard.locator('[data-testid=supervisor-mission-defaults]').click();
  assert.equal(await page.locator('[data-testid=supervisor-default-scope]').inputValue(),'Default scope');
  await page.locator('[data-testid=supervisor-default-scope]').fill('New future scope');
  await page.click('[data-testid=dlg-ok]');
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-mission-defaults]')?.textContent.includes('v2'));
  snapshot=(await request('orchStatus')).data;
  assert.equal(snapshot.tasks[missionRoot.id].mission.scope,'Booking totals only');
  assert.equal(snapshot.agents['fixture-two'].missionDefaults.scope,'New future scope');
  console.log('PASS supervisor defaults persisted, prefilled and isolated from existing missions');
  // Team overview uses orchestration project identity, not the display group or default link alone.
  const dashboard=supervisorCard.locator('[data-testid=supervisor-dashboard]');
  await dashboard.waitFor();
  assert.equal(await dashboard.locator('[data-testid=supervisor-team-counts]').textContent(),'1 workers · 1 active · 0 accepted · 0 held');
  assert.match(await dashboard.locator('[data-testid=supervisor-team-progress]').textContent(),/0 \/ 2 criteria verified/);
  assert.match(await dashboard.locator('[data-worker-id="fixture-one"]').textContent(),/Supervisor UI mission/);
  const dashboardFixture={...snapshot,agents:{...snapshot.agents,
    'fixture-team-peer':{id:'fixture-team-peer',name:'Peer worker',role:'executor',projectId,session:'active',defaultSupervisorId:null},
    'fixture-foreign-peer':{id:'fixture-foreign-peer',name:'FOREIGN TEAM FIXTURE',role:'executor',projectId:'different-project',session:'active',defaultSupervisorId:'fixture-two'}},
    tasks:{...snapshot.tasks,
      'fixture-team-held':{...missionRoot,id:'fixture-team-held',rootId:'fixture-team-held',agentId:'fixture-team-peer',title:'Held peer task'},
      'fixture-foreign-task':{...missionRoot,id:'fixture-foreign-task',rootId:'fixture-foreign-task',projectId:'different-project',agentId:'fixture-foreign-peer',title:'FOREIGN TASK FIXTURE'}},
    rootStatus:{...snapshot.rootStatus,'fixture-team-held':'blocked','fixture-foreign-task':'accepted'},
    progress:{...snapshot.progress,tasks:{...snapshot.progress.tasks,'fixture-team-held':{verified:1,items:2},'fixture-foreign-task':{verified:99,items:99}}}};
  await page.evaluate(s=>chrome.storage.session.set({orchestrator:s}),dashboardFixture);
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-team-counts]')?.textContent==='2 workers · 2 active · 0 accepted · 1 held');
  assert.match(await dashboard.locator('[data-testid=supervisor-team-progress]').textContent(),/1 \/ 4 criteria verified/);
  assert.equal(await dashboard.locator('[data-testid=supervisor-worker-row]').first().getAttribute('data-worker-id'),'fixture-team-peer');
  assert.match(await dashboard.textContent(),/Held peer task/);
  assert.doesNotMatch(await dashboard.textContent(),/FOREIGN TEAM FIXTURE|FOREIGN TASK FIXTURE/);
  await page.evaluate(s=>chrome.storage.session.set({orchestrator:s}),snapshot);
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-team-counts]')?.textContent==='1 workers · 1 active · 0 accepted · 0 held');
  console.log('PASS team overview counts, explicit assignment, held priority and project isolation');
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
  await page.locator('#workspace-advanced').click();
  await mission.waitFor();
  await mission.locator('[data-testid=mission-pause-toggle]').click();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-progress]')?.textContent.includes('paused'));
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=mission-pause-toggle]')?.textContent==='Resume mission');
  await page.reload();
  await page.locator('#workspace-advanced').click();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-pause-toggle]')?.textContent==='Resume mission');
  await supervisorCard.locator('[data-testid=mission-pause-toggle]').click();
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-one"] [data-testid=mission-pause-toggle]')?.textContent==='Pause mission');
  snapshot=(await request('orchStatus')).data;
  assert.equal(snapshot.tasks[missionRoot.id].missionPaused,false);
  await page.waitForFunction(()=>document.querySelector('[data-agent-id="fixture-two"] [data-testid=supervisor-team-counts]')?.textContent==='1 workers · 1 active · 0 accepted · 0 held');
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
  // Entire supervised workflow through the packaged extension and its real message handlers.
  // All conversation URLs are intercepted locally; manual-send acknowledgements are test fixtures.
  const html=await readFile('tests/mock/conversation.html','utf8');
  const js=await readFile('tests/mock/mock.js','utf8');
  await context.route('https://chatgpt.com/**',route=>{
    const pathname=new URL(route.request().url()).pathname;
    if(pathname==='/mock/mock.js')return route.fulfill({contentType:'text/javascript',body:js});
    if(/^\/(?:g\/g-p-[a-f0-9]{32}-fixture\/)?c\/[a-f0-9-]+$/.test(pathname))return route.fulfill({contentType:'text/html',body:html});
    return route.abort();
  });
  const projectPath='https://chatgpt.com/g/g-p-'+'a'.repeat(32)+'-fixture/c/';
  const otherPath='https://chatgpt.com/g/g-p-'+'b'.repeat(32)+'-fixture/c/';
  const bindLocal=async(suffix,name,role,viaUI=false)=>{
    const url=projectPath+'00000000-0000-4000-8000-0000000000'+suffix;
    const tab=await context.newPage();await tab.goto(url);await tab.waitForSelector('#composer-input');
    const tabId=await page.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url)?.id,url);
    assert.ok(tabId);
    if(viaUI){
      await page.bringToFront();
      const add=page.locator('[data-testid=add-box]');
      if(!(await add.evaluate(d=>d.open)))await add.locator('summary').click();
      const candidate=page.locator('[data-testid=tab-item]').filter({hasText:url});
      await candidate.locator('[data-testid=use-tab]').click();
      await page.fill('[data-testid=add-name]',name);
      await page.selectOption('[data-testid=add-orch-project]',projectId);
      await page.selectOption('[data-testid=add-role]',role);
      await page.click('[data-testid=add-submit]');
      await page.waitForFunction(n=>[...document.querySelectorAll('[data-testid=agent]')].some(a=>a.querySelector('.name')?.textContent.startsWith(n)&&a.querySelector('[data-testid=supervisor-summary]')),name);
      const id=await page.evaluate(async n=>(await chrome.storage.local.get('agents')).agents.find(a=>a.name===n).id,name);
      return {id,tab,url};
    }
    const r=await request('addAgent',{tabId,name,project:'Supervisor fixture',projectId,role,environment:'Test'});
    assert.equal(r.ok,true,JSON.stringify(r));
    return {id:r.data.id,tab,url};
  };
  const w=await bindLocal('11','Packet worker','executor');
  const s=await bindLocal('12','Packet supervisor','supervisor',true);
  assert.equal((await request('orchStatus')).data.agents[s.id].role,'supervisor');
  const supCard=page.locator('[data-agent-id="'+s.id+'"][data-testid=agent]');
  await supCard.locator('[data-testid=configure-supervisor]').click();
  await page.selectOption('[data-testid=supervisor-link-worker]',w.id);
  await page.click('[data-testid=dlg-ok]');
  const workerCard=page.locator('[data-agent-id="'+w.id+'"][data-testid=agent]');
  await workerCard.locator('[data-testid=open-supervisor-chat]').waitFor();
  assert.match(await workerCard.locator('[data-testid=supervisor-summary]').textContent(),/Matching ChatGPT Project paths/);
  await supCard.locator('[data-testid=open-worker-chat]').waitFor();
  assert.equal((await request('orchStatus')).data.agents[w.id].defaultSupervisorId,s.id);
  // Closing and reopening uses the real bound chat, not a generated API session.
  await s.tab.close();
  const reopening=context.waitForEvent('page',{timeout:10000});
  await workerCard.locator('[data-testid=open-supervisor-chat]').click();
  const reopened=await reopening;
  await reopened.waitForURL(s.url);
  assert.ok(reopened,'Supervisor conversation reopened');
  await reopened.waitForSelector('#composer-input');s.tab=reopened;
  assert.equal(await reopened.evaluate(()=>window.__mock?.submitted?.length),0);
  await page.bringToFront();
  // Visible conflicting project URL is refused even though DRVO project assignment matches.
  await w.tab.goto(w.url.replace(projectPath,otherPath));await w.tab.waitForSelector('#composer-input');
  const wrongProject=await request('setAgentSupervisor',{agentId:w.id,supervisorId:s.id});
  assert.equal(wrongProject.ok,false,JSON.stringify(wrongProject));assert.match(JSON.stringify(wrongProject),/supervisor-chat-project-mismatch/);
  await w.tab.goto(w.url);await w.tab.waitForSelector('#composer-input');
  await request('revalidate');
  console.log('PASS direct supervisor chat registration, worker linking, reopen and visible project mismatch guard; no sends');
  await request('orchStart');
  const created=await request('createTask',{projectId,executorId:w.id,title:'Packet lifecycle fixture',criteria:['Verify regression'],mission:{objective:'Verify regression',scope:'Regression only'}});
  assert.equal(created.ok,true,JSON.stringify(created));
  const rootId=created.data.id;
  const snap=async()=> (await request('orchStatus')).data;
  const step=async(kind)=>{
    const x=await snap();
    const u=Object.values(x.tasks).find(t=>t.rootId===rootId&&t.kind===kind&&t.status==='awaiting-operator');
    assert.ok(u,'Expected prepared '+kind);return u;
  };
  const acknowledge=async u=>{
    const r=await request('operatorSentManually',{unitId:u.id,agentId:u.agentId});
    assert.equal(r.ok,true,JSON.stringify(r));
  };
  const raw=async(u,result,override={})=>{
    const root=(await snap()).tasks[rootId];
    return JSON.stringify({protocol:'drvo-supervision/1',kind:u.kind==='work'?'worker-result':'supervisor-decision',projectId,rootId,unitId:u.id,agentId:u.agentId,round:u.round,missionVersion:root.mission.version,result,...override});
  };
  const importCard=page.locator('[data-agent-id="'+w.id+'"] [data-mission-id="'+rootId+'"]');
  await page.bringToFront();
  const startImport=async()=>{
    await importCard.locator('[data-testid=mission-import]').click();
    await page.locator('[data-testid=supervision-packet]').waitFor();
  };
  const paste=async (value,next=false)=>{await page.locator('[data-testid=supervision-packet]').fill(value);await page.click(next?'[data-testid=supervision-import-next]':'[data-testid=supervision-import-submit]');};
  const error=page.locator('[data-testid=supervision-packet-error]');
  const expectError=async code=>{await page.waitForFunction(code=>document.querySelector('[data-testid=supervision-packet-error]')?.textContent.includes(code),code);assert.equal(await page.locator('#supervision-import-dialog').evaluate(d=>d.open),true);};
  const doneImport=async()=>page.waitForFunction(()=>!document.getElementById('supervision-import-dialog').open);
  const workerResult=(result)=>({summary:'Regression run',claimed:[rootId+':c1'],refs:{repos:[],files:[],branches:[],commits:[],prs:[]},tests:[{name:'Regression',result,note:'Fixture result'}],remaining:'',proposedNext:'Review'});
  let u=await step('work');
  // A project move after preparation must block both submission paths, not just initial linking.
  await w.tab.goto(w.url.replace(projectPath,otherPath));await w.tab.waitForSelector('#composer-input');
  await request('revalidate');
  for (const [type,payload] of [
    ['operatorSentManually',{unitId:u.id,agentId:u.agentId}],
    ['send',{agentId:u.agentId,unitId:u.id,command:u.prepared,preparedText:u.prepared,liveConfirmed:false}]
  ]) {
    const denied=await request(type,payload);
    assert.equal(denied.ok,false,JSON.stringify(denied));
    assert.match(JSON.stringify(denied),/supervisor-chat-project-mismatch/);
    const unchanged=(await snap()).tasks[u.id];
    assert.equal(unchanged.status,'awaiting-operator');
    assert.equal(unchanged.attempts,0);
  }
  assert.equal(await w.tab.evaluate(()=>window.__mock?.submitted?.length),0);
  await w.tab.goto(w.url);await w.tab.waitForSelector('#composer-input');
  await request('revalidate');
  console.log('PASS project move after preparation blocks both send and manual acknowledgement');
  // An edited or stale structured command must fail before claiming the step or reaching the adapter.
  for (const [command,preparedText] of [[u.prepared+' changed',u.prepared],[u.prepared,'stale']]) {
    const denied=await request('send',{agentId:u.agentId,unitId:u.id,command,preparedText,liveConfirmed:false});
    assert.equal(denied.ok,false,JSON.stringify(denied));
    assert.match(JSON.stringify(denied),/mission-instruction-modified/);
    const unchanged=(await snap()).tasks[u.id];
    assert.equal(unchanged.status,'awaiting-operator');
    assert.equal(unchanged.attempts,0);
  }
  await acknowledge(u);await startImport();
  const wrong=await raw(u,workerResult('FAIL'),{agentId:s.id});
  await paste(wrong);await expectError('packet-identity-mismatch');
  assert.equal(await page.locator('[data-testid=supervision-packet]').inputValue(),wrong);
  await page.locator('[data-testid=supervision-open-source]').click();
  await page.bringToFront();
  assert.equal(await page.locator('[data-testid=supervision-packet]').inputValue(),wrong,'opening source preserves pasted text');
  // A single explicit handoff reopens the saved destination and loads, but never submits.
  await s.tab.close();
  await request('revalidate');
  assert.equal((await snap()).agents[s.id].availability.ok,false);
  const nextOpened=context.waitForEvent('page',{timeout:15000});
  await paste('```json\n'+await raw(u,workerResult('FAIL'))+'\n```',true);
  s.tab=await nextOpened;await s.tab.waitForURL(s.url);await s.tab.waitForSelector('#composer-input');
  await doneImport();await page.bringToFront();
  assert.equal(await s.tab.evaluate(()=>window.__mock?.submitted?.length),0);
  // Chrome may still be loading when recovery returns. The reconnect event prepares
  // the unit; if it was not yet ready, the explicit load button remains the fallback.
  await importCard.locator('[data-testid=mission-load]').waitFor();
  if(!(await page.locator('[data-testid=cmd]').inputValue()))await importCard.locator('[data-testid=mission-load]').click();
  await page.waitForFunction(()=>document.querySelector('[data-testid=cmd]').value.includes('Regression'));
  u=await step('review');
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),u.prepared);
  assert.equal((await snap()).tasks[u.id].attempts,0);
  assert.equal(await page.locator('[data-testid=live-confirm]').isChecked(),false);
  // Switching to another agent must not leave the staged supervisor command as an untracked draft.
  assert.equal((await request('selectAgent',{agentId:w.id})).ok,true);
  await page.waitForFunction(()=>document.querySelector('[data-testid=cmd]').value==='');
  assert.equal(await page.locator('[data-testid=live-confirm]').isChecked(),false);
  // Even an explicit load cannot overwrite an unrelated draft.
  await page.locator('[data-testid=cmd]').fill('Unrelated draft before manual load');
  await importCard.locator('[data-testid=mission-load]').click();
  await page.waitForFunction(()=>document.querySelector('[data-testid=status]').textContent.includes('draft was preserved'));
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),'Unrelated draft before manual load');
  await page.locator('[data-testid=cmd]').fill('');
  await importCard.locator('[data-testid=mission-load]').click();
  await page.waitForFunction(text=>document.querySelector('[data-testid=cmd]').value===text,u.prepared);
  await page.locator('[data-testid=detach-task]').click();assert.equal(u.agentId,s.id);await acknowledge(u);await startImport();
  const approve={action:'COMPLETE',verdict:'approved',notes:'Fixture approval',reworkCriteria:[],evidence:'Fixture evidence'};
  await paste(await raw(u,approve));await expectError('mission-reported-tests-failed');
  await paste(await raw(u,{action:'VERIFY',verdict:'rework',notes:'Rerun Regression',reworkCriteria:[rootId+':c1'],evidence:'Reported failure'}),true);await doneImport();await page.bringToFront();
  u=await step('work');assert.match(u.prepared,/Regression/);
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),u.prepared);
  assert.equal(await w.tab.evaluate(()=>window.__mock?.submitted?.length),0);
  await page.locator('[data-testid=detach-task]').click();await acknowledge(u);
  // Enter the draft BEFORE opening the modal: the native dialog makes background controls inert.
  await page.locator('[data-testid=cmd]').fill('Preserve unrelated draft');
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),'Preserve unrelated draft');
  await supCard.locator('[data-testid=supervisor-inbox]').click();
  assert.equal(await page.locator('#supervision-import-title').textContent(),'Supervisor Inbox');
  assert.equal(await page.locator('[data-testid=supervision-open-source]').isDisabled(),true);
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),'Preserve unrelated draft');
  const inboxWrong=await raw(u,workerResult('PASS'),{projectId:'foreign-project'});
  await paste(inboxWrong);await expectError('packet-identity-mismatch');
  assert.equal(await page.locator('[data-testid=supervision-packet]').inputValue(),inboxWrong);
  await paste(await raw(u,workerResult('PASS')),true);await doneImport();
  await page.waitForFunction(()=>document.querySelector('[data-testid=status]').textContent.includes('draft was preserved'));
  assert.equal(await page.locator('[data-testid=cmd]').inputValue(),'Preserve unrelated draft');
  await page.locator('[data-testid=cmd]').fill('');
  u=await step('review');await acknowledge(u);
  await supCard.locator('[data-testid=supervisor-inbox]').click();
  await paste(await raw(u,approve));await doneImport();
  const final=await snap();
  assert.equal(final.rootStatus[rootId],'accepted');
  assert.equal(final.progress.tasks[rootId].verified,1);
  const finalDashboard=supCard.locator('[data-testid=supervisor-dashboard]');
  await page.waitForFunction(id=>document.querySelector('[data-agent-id="'+id+'"] [data-testid=supervisor-team-counts]')?.textContent==='1 workers · 0 active · 1 accepted · 0 held',s.id);
  assert.match(await finalDashboard.locator('[data-testid=supervisor-team-progress]').textContent(),/1 \/ 1 criteria verified/);
  assert.equal(final.tasks[rootId].lastSupervisorDecision.evidenceAssessment.independentlyVerified,false);
  assert.equal((await page.evaluate(()=>chrome.storage.local.get('settings'))).settings.liveEnabled,false);
  await w.tab.close();await s.tab.close();
  console.log('PASS packaged supervised lifecycle: exact next-chat recovery, draft and agent-switch protection, identity rejection, failed evidence refusal, correction, acceptance; no live sends');

  // Register via the actual serialized registry API. A direct storage read/write here can
  // race the tab-close handlers above and lose the newly inserted fixture agents.
  // All conversation pages are fulfilled by the existing local route; no live network or sends.
  const cockpitPath='https://chatgpt.com/g/g-p-'+'c'.repeat(32)+'-fixture/c/';
  const cockpitTabs=[];
  const cockpitIds=[];
  const cockpitErrors=[];
  page.on('pageerror',error=>cockpitErrors.push(error.message));
  for(const [i,name] of ['Cockpit supervisor','Cockpit worker','Cockpit additional'].entries()){
    const url=cockpitPath+'00000000-0000-4000-8000-0000000000'+(21+i);
    const tab=await context.newPage();
    cockpitTabs.push(tab);
    await tab.goto(url);
    await tab.waitForSelector('#composer-input');
    const tabId=await page.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url)?.id,url);
    assert.ok(tabId,'Local cockpit fixture tab');
    const added=await request('addAgent',{tabId,name,project:'Cockpit fixture',environment:'Test'});
    assert.equal(added.ok,true,JSON.stringify(added));
    assert.equal(added.data.conversationUrl,url);
    cockpitIds.push(added.data.id);
  }
  const [cockpitSupervisor,cockpitWorker,cockpitAdditional]=cockpitIds;
  await page.bringToFront();
  const discovered=page.locator('[data-testid=cockpit-discovered]').filter({hasText:'Cockpit fixture'});
  try{
    await page.waitForFunction(ids=>ids.every(id=>[...document.querySelectorAll('[data-testid=agent]')].some(n=>n.dataset.agentId===id)),cockpitIds);
    await discovered.getByRole('button',{name:'Set up team',exact:true}).waitFor();
  }catch(error){
    const diagnostics=await page.evaluate(async ids=>{
      const {agents=[]}=await chrome.storage.local.get('agents');
      const {orchestrator}=await chrome.storage.session.get('orchestrator');
      return {registered:agents.filter(a=>ids.includes(a.id)).map(a=>({id:a.id,targetId:a.targetId,project:a.project,conversationUrl:a.conversationUrl})),
        managed:ids.map(id=>orchestrator?.agents?.[id]||null),discovery:document.getElementById('cockpit-discovery')?.textContent,
        dashboardVisible:document.body.classList.contains('workspace')};
    },cockpitIds);
    throw Error('Cockpit discovery failed: '+JSON.stringify({diagnostics,pageErrors:cockpitErrors})+'; '+error.message);
  }
  await discovered.getByRole('button',{name:'Set up team',exact:true}).click();
  await page.selectOption('[data-testid=dlg-supervisor]',cockpitSupervisor);
  assert.equal(await page.locator('[data-testid=dlg-workers] input[value="'+cockpitSupervisor+'"]').isDisabled(),true);
  await page.locator('[data-testid=dlg-workers] input[value="'+cockpitWorker+'"]').check();
  await page.click('[data-testid=dlg-ok]');
  await page.waitForFunction(()=>document.getElementById('cockpit-feedback')?.dataset.setupState==='saved' && document.getElementById('cockpit-feedback').textContent==='Team saved. No messages sent.');
  let cockpit=(await request('orchStatus')).data;
  const cockpitProject=cockpit.agents[cockpitSupervisor].projectId;
  assert.equal(cockpit.agents[cockpitWorker].defaultSupervisorId,cockpitSupervisor);
  assert.equal(cockpit.agents[cockpitAdditional],undefined);
  await discovered.getByRole('button',{name:'Complete team',exact:true}).click();
  assert.equal(await page.locator('#cockpit-feedback').getAttribute('data-setup-state'),'editing');
  assert.equal(await page.locator('#cockpit-feedback').textContent(),'');
  await page.selectOption('[data-testid=dlg-supervisor]',cockpitSupervisor);
  await page.locator('[data-testid=dlg-workers] input[value="'+cockpitAdditional+'"]').check();
  await page.click('[data-testid=dlg-ok]');
  await page.waitForFunction(()=>document.getElementById('cockpit-feedback')?.dataset.setupState==='saved' && document.getElementById('cockpit-feedback').textContent==='Team saved. No messages sent.');
  cockpit=(await request('orchStatus')).data;
  assert.equal(cockpit.agents[cockpitAdditional].projectId,cockpitProject);
  assert.equal(cockpit.agents[cockpitAdditional].defaultSupervisorId,cockpitSupervisor);
  const teamMap=page.locator('[data-testid=cockpit-team-supervisor][data-supervisor-id="'+cockpitSupervisor+'"]');
  await teamMap.locator('[data-worker-id="'+cockpitAdditional+'"]').waitFor();
  assert.equal(await teamMap.locator('[data-testid=cockpit-team-worker]').count(),2);
  assert.equal(await teamMap.getByRole('button',{name:'Inbox',exact:true}).count(),1);
  const rejected=await request('assignAgent',{agentId:cockpitAdditional,projectId,role:'executor',expectedUnassigned:true,expectedChatProject:'g-p-'+'c'.repeat(32)});
  assert.equal(rejected.ok,false);
  assert.equal((await request('orchStatus')).data.agents[cockpitAdditional].projectId,cockpitProject);
  // A task draft is scoped to its original project; the project shortcut must not move it.
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Cockpit fixture'}).getByRole('button',{name:'New task',exact:true}).click();
  await page.locator('#tf-title').fill('Unsaved cockpit task');
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Supervisor fixture'}).getByRole('button',{name:'Open project',exact:true}).click();
  assert.equal(await page.locator('#project-title').textContent(),'Cockpit fixture');
  assert.equal(await page.locator('#tf-title').inputValue(),'Unsaved cockpit task');
  assert.match(await page.locator('#task-form-feedback').textContent(),/Save or discard/);
  await page.locator('#tf-discard').click();
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Supervisor fixture'}).getByRole('button',{name:'Open project',exact:true}).click();
  assert.equal(await page.locator('#project-title').textContent(),'Supervisor fixture');
  await page.locator('[data-testid=tab-comms]').click();
  await page.locator('#pf-body').fill('Unsaved project decision');
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Cockpit fixture'}).getByRole('button',{name:'Open project',exact:true}).click();
  assert.equal(await page.locator('#project-title').textContent(),'Supervisor fixture');
  assert.equal(await page.locator('#pf-body').inputValue(),'Unsaved project decision');
  assert.match(await page.locator('#post-form-feedback').textContent(),/Post or discard/);
  await page.locator('#pf-discard').click();
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Cockpit fixture'}).getByRole('button',{name:'Team',exact:true}).click();
  await page.locator('[data-worker-id="'+cockpitWorker+'"] [data-testid=cockpit-new-mission]').click();
  assert.match(await page.locator('#dlg-body').textContent(),/New supervised mission/);
  await page.click('[data-testid=dlg-cancel]');
  const cockpitTask=await request('createTask',{projectId:cockpitProject,title:'Cockpit task',executorId:cockpitWorker,criteria:['evidence']});
  assert.equal(cockpitTask.ok,true,JSON.stringify(cockpitTask));
  await page.locator('[data-testid=cockpit-project]').filter({hasText:'Cockpit fixture'}).getByRole('button',{name:'Open project',exact:true}).click();
  await page.locator('#cockpit-board-toggle').click();
  await page.locator('#cockpit-board').getByRole('button',{name:/Cockpit task/}).click();
  assert.equal(await page.locator('[data-task-id="'+cockpitTask.data.id+'"][data-testid=task]').isVisible(),true);
  assert.equal(await page.locator('#cockpit-board').isHidden(),true);
  await page.locator('#cockpit-supervisors article').filter({hasText:'Cockpit supervisor'}).getByRole('button',{name:'Open inbox'}).click();
  await page.locator('#supervision-import-title').waitFor({state:'visible'});
  assert.equal(await page.locator('#supervision-import-title').textContent(),'Supervisor Inbox');
  assert.equal((await page.evaluate(()=>chrome.storage.local.get('settings'))).settings.liveEnabled,false);
  for(const tab of cockpitTabs)assert.equal(await tab.evaluate(()=>window.__mock?.submitted?.length),0);
  assert.deepEqual(cockpitErrors,[]);
  console.log('PASS cockpit discovery, setup, completion, assignment guard, board navigation and inbox shortcut without live sends');
  await page.keyboard.press('Escape');
  await page.locator('.workspace-nav a[data-screen="projects"]').click();
  assert.equal(await page.locator('#advanced-workspace').isHidden(),true);
  await page.locator('.workspace-nav a[data-screen="agents"]').click();
  assert.equal(await page.locator('#agent-list').isVisible(),true);
  assert.equal(await page.locator('#h-cmd').isVisible(),true);
  await page.locator('.workspace-nav a[data-screen="attention"]').click();
  assert.equal(await page.locator('#h-queues').isVisible(),true);
  await page.locator('.workspace-nav a[data-screen="projects"]').click();
  await page.locator('#cockpit-new').click();
  await page.selectOption('[data-testid=onboarding-mode]','existing');
  await page.locator('[data-testid=onboarding-existing-team]').waitFor({state:'visible'});
  assert.ok(await page.locator('[data-testid=onboarding-existing-team] option').count()>1);
  const projectCount=Object.keys((await request('orchStatus')).data.projects).length;
  await page.selectOption('[data-testid=onboarding-existing-team]','g-p-'+'c'.repeat(32));
  assert.equal(await page.locator('[data-testid=onboarding-manual]').isHidden(),true);
  await page.locator('[data-testid=onboarding-existing-next]').click();
  await page.locator('#focused-project-title').filter({hasText:'Cockpit fixture'}).waitFor({state:'visible'});
  assert.equal(Object.keys((await request('orchStatus')).data.projects).length,projectCount);
  await page.locator('.workspace-nav a[data-screen="projects"]').click();
  await page.locator('#cockpit-new').click();
  await page.selectOption('[data-testid=onboarding-mode]','new');
  assert.equal(await page.locator('[data-testid=onboarding-existing-team]').isHidden(),true);
  await page.locator('[data-testid=onboarding-name]').fill('Scratch fixture');
  await page.locator('[data-testid=onboarding-goal]').fill('Start with a supervisor only');
  await page.locator('[data-testid=onboarding-create]').click();
  await page.locator('[data-testid=onboarding-tab]').waitFor();
  const scratch=Object.values((await request('orchStatus')).data.projects).find(p=>p.name==='Scratch fixture');
  assert.ok(scratch);
  assert.equal(Object.values((await request('orchStatus')).data.agents).filter(a=>a.projectId===scratch.id).length,0);
  const freshPath='https://chatgpt.com/g/g-p-'+'d'.repeat(32)+'-fixture/c/';
  const fresh=[];
  for(let i=0;i<2;i++){
    const url=freshPath+'00000000-0000-4000-8000-0000000000'+(31+i);
    const tab=await context.newPage();await tab.goto(url);await tab.waitForSelector('#composer-input');
    const tabId=await page.evaluate(async url=>(await chrome.tabs.query({})).find(t=>t.url===url)?.id,url);
    fresh.push({tab,url,tabId});
  }
  await page.bringToFront();
  await page.locator('[data-testid=onboarding-refresh]').click();
  await page.locator('[data-testid=onboarding-tab] option[value="'+fresh[0].tabId+'"]').waitFor({state:'attached'});
  await page.selectOption('[data-testid=onboarding-tab]',String(fresh[0].tabId));
  await page.locator('[data-testid=onboarding-bind]').click();
  await page.getByRole('button',{name:'Connect worker',exact:true}).waitFor();
  const sup=Object.values((await request('orchStatus')).data.agents).find(a=>a.projectId===scratch.id&&a.role==='supervisor');
  assert.ok(sup);
  await page.locator('[data-testid=onboarding-agent-name]').fill('Scratch QA');
  await page.locator('[data-testid=onboarding-tab] option[value="'+fresh[1].tabId+'"]').waitFor({state:'attached'});
  await page.selectOption('[data-testid=onboarding-tab]',String(fresh[1].tabId));
  await page.locator('[data-testid=onboarding-bind]').click();
  await page.locator('.onboarding-member').filter({hasText:'Scratch QA'}).waitFor();
  const members=Object.values((await request('orchStatus')).data.agents).filter(a=>a.projectId===scratch.id);
  assert.equal(members.length,2);assert.equal(members.find(a=>a.role==='executor').defaultSupervisorId,sup.id);
  assert.equal((await request('bindProjectChat',{projectId:scratch.id,role:'executor',name:'Wrong',tabId:fresh[1].tabId,expectedUrl:fresh[0].url})).ok,false);
  await page.locator('[data-testid=onboarding-finish]').click();
  await page.locator('#focused-project-title').filter({hasText:'Scratch fixture'}).waitFor();
  assert.equal(await page.locator('#project-cockpit').isHidden(),true);
  assert.equal(await page.locator('#cockpit-team-map').isVisible(),true);
  assert.equal(await page.locator('#project-quick-control').isVisible(),true);
  assert.match(await page.locator('#project-quick-control').textContent(),/Auto Pilot 0\/2 enabled/);
  assert.equal(await page.locator('[data-testid=project-quick-pause]').textContent(),'Pause project');
  await page.locator('[data-testid=project-quick-pause]').click();
  await page.locator('[data-testid=project-quick-pause]').filter({hasText:'Resume project'}).waitFor();
  assert.equal((await request('orchStatus')).data.projects[scratch.id].paused,true);
  await page.locator('[data-testid=project-quick-pause]').click();
  await page.locator('[data-testid=project-quick-pause]').filter({hasText:'Pause project'}).waitFor();
  assert.equal(!!(await request('orchStatus')).data.projects[scratch.id].paused,false);
  assert.equal((await page.evaluate(()=>chrome.storage.local.get('settings'))).settings.liveEnabled,false);
  await page.locator('[data-testid=project-auto-settings] summary').click();
  const auto=page.locator('.project-auto-agent[data-agent-id="'+sup.id+'"] [data-testid=project-autopilot-enabled]');
  await auto.check();
  await page.waitForFunction(async id=>(await chrome.storage.local.get('autoPilot')).autoPilot?.[id]?.enabled===true,sup.id);
  await page.locator('[data-testid=project-auto-settings] summary').filter({hasText:'1/2 enabled'}).waitFor();
  assert.equal(await page.locator('[data-testid=project-auto-settings]').evaluate(n=>n.open),true);
  await auto.uncheck();
  await page.waitForFunction(async id=>(await chrome.storage.local.get('autoPilot')).autoPilot?.[id]?.enabled===false,sup.id);
  await page.locator('[data-testid=project-auto-settings] summary').filter({hasText:'0/2 enabled'}).waitFor();
  assert.equal(await page.locator('#team-list').isHidden(),true);
  for(const {tab} of fresh)assert.equal(await tab.evaluate(()=>window.__mock?.submitted?.length),0);
  assert.deepEqual(cockpitErrors,[]);
  console.log('PASS scratch project, supervisor-only start, real URL binding, worker linking and focused pages; no sends');
  // Workflow uses saved identities, not the current tab. Exercise actual packaged UI.
  for(const {tab} of fresh)await tab.close();
  await page.bringToFront();
  await page.locator('#new-workflow').click();
  const scratchWorker=members.find(a=>a.role==='executor');
  assert.equal(await page.locator('[data-testid=workflow-supervisor]').inputValue(),sup.id);
  assert.equal(await page.locator('[data-testid=workflow-worker]').inputValue(),scratchWorker.id);
  await page.locator('[data-testid=workflow-goal]').fill('Review essential treasury logic');
  await page.locator('[data-testid=workflow-prepare]').click();
  await page.locator('[data-testid=workflow-card]').waitFor();
  const workflow=(await request('orchStatus')).data;
  const wf=Object.values(workflow.tasks).find(t=>t.id.startsWith('wf-')&&t.id===t.rootId&&t.projectId===scratch.id);
  assert.ok(wf);assert.equal(workflow.tasks[wf.id+'#plan'].agentId,sup.id);
  assert.deepEqual(wf.children,[]);
  assert.equal((await page.evaluate(()=>chrome.storage.local.get('settings'))).settings.liveEnabled,false);
  assert.match(await page.locator('[data-testid=workflow-progress]').textContent(),/Plan pending/);
  assert.equal((await request('prepareWorkflow',{projectId:scratch.id,supervisor:sup.id,worker:scratchWorker.id,title:'Duplicate',goal:'Duplicate',strategy:'fast'})).ok,false);
  assert.deepEqual(cockpitErrors,[]);
  await page.locator('[data-testid=workflow-pause]').click();
  await page.getByRole('button',{name:'Resume workflow',exact:true}).waitFor();
  assert.equal((await request('orchStatus')).data.tasks[wf.id].missionPaused,true);
  await page.getByRole('button',{name:'Resume workflow',exact:true}).click();
  await page.locator('[data-testid=workflow-pause]').filter({hasText:'Pause workflow'}).waitFor();
  assert.equal(!!(await request('orchStatus')).data.tasks[wf.id].missionPaused,false);
  console.log('PASS workflow setup from closed saved chats, supervisor-first group, truthful progress, duplicate refusal and scoped pause/resume; no sends');




} finally { await context?.close(); await rm(profile,{recursive:true,force:true}); }
