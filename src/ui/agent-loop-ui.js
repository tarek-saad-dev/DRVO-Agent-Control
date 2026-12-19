import {classifyUrl,sameConversation} from '../lib/policy.js';
const $=id=>document.getElementById(id);
const KEY='agentLoop.links';
const TASKS_KEY='agentLoop.tasks.v1';
const BUSINESSES=['DRVO Tech','Cut Salon','Creative Marketing','Hawai','Personal'];
const CLI_TYPES=['opencode','kilo','claude'];
const DEFAULT_MODELS={opencode:'opencode/deepseek-v4.1-flash-free',kilo:'kilo/upstage/solar-mini-4-5-free',claude:'sonnet'};
const PROVIDER_NAMES={opencode:'OpenCode',kilo:'Kilo',claude:'Claude'};
const taskId=new URLSearchParams(location.search).get('task')||null;
let state=null,busy=false,loaded=false,enabled=false,rows=[],writeTail=Promise.resolve(),refreshToken=0,taskMeta=null;
const emptySupervisor=()=>({type:'chatgpt',url:'',projectDir:'',model:'',sessionId:null,workerId:null,peerId:null});
let sup=emptySupervisor();
const running=()=>state?.status==='running';
const peers=()=>state?.workers|| (state?.worker?[state.worker]:[]);
const isCliType=t=>CLI_TYPES.includes(t);
const isOC=p=>isCliType(p?.targetId)||isCliType(p?.type);
const providerOf=p=>{const v=p?.targetId||p?.type;return isCliType(v)?v:'opencode';};
const supIsCli=()=>isCliType(sup.type);
const supEntry=()=>{if(supIsCli()){const entry={type:sup.type,projectDir:String(sup.projectDir||'').trim(),model:String(sup.model||DEFAULT_MODELS[sup.type]||'').trim()};if(sup.sessionId)entry.sessionId=sup.sessionId;if(sup.workerId)entry.workerId=sup.workerId;return entry;}return {type:sup.type==='freebuff'?'freebuff':'chatgpt',url:String(sup.url||'').trim()};};
const supLinks=()=>({supervisorUrl:supIsCli()?'':String(sup.url||'').trim(),supervisor:supEntry()});
const rowId=()=>crypto.randomUUID();
async function call(type,args={}){const r=await chrome.runtime.sendMessage({type,...args});if(!r?.ok)throw Error(r?.error||'DRVO is not available.');return r.data;}
function workerEntry(r){
  if(isCliType(r.type)){const entry={type:r.type,projectDir:String(r.projectDir||'').trim(),model:String(r.model||DEFAULT_MODELS[r.type]||'').trim()};if(r.sessionId)entry.sessionId=r.sessionId;if(r.workerId)entry.workerId=r.workerId;return entry;}
  return r.url.trim();
}
function linksValue(){const supLink=supLinks();return {supervisorUrl:supLink.supervisorUrl,supervisor:supLink.supervisor,workers:rows.map(r=>isCliType(r.type)
  ? {type:r.type,url:'',projectDir:r.projectDir||'',model:r.model||DEFAULT_MODELS[r.type],...(r.sessionId?{sessionId:r.sessionId}:{}),...(r.workerId?{workerId:r.workerId}:{})}
  : {type:r.type||'chatgpt',url:r.url}),workerUrls:rows.filter(r=>!isCliType(r.type)&&r.url).map(r=>r.url)};}
function save(){if(!loaded)return;if(taskId&&running())return;const value=linksValue();writeTail=writeTail.catch(()=>{}).then(()=>taskId
  ? call('agentTaskUpdate',{taskId,patch:{supervisorUrl:value.supervisorUrl,supervisor:value.supervisor,workers:value.workers}})
  : chrome.storage.local.set({[KEY]:value}));writeTail.catch(showError);}
function saveMeta(patch){if(!loaded||!taskId)return;writeTail=writeTail.catch(()=>{}).then(()=>call('agentTaskUpdate',{taskId,patch}));writeTail.catch(showError);}
function showError(e){$('error').hidden=false;$('error').textContent=String(e?.message||e);}
function clearError(){$('error').hidden=true;}
async function open(url){const c=classifyUrl(url.trim());if(!c.ok)throw Error('Enter a valid conversation URL.');const tabs=(await chrome.tabs.query({})).filter(t=>sameConversation(t.pendingUrl||t.url||'',c.canonicalUrl));if(tabs.length===1){await chrome.tabs.update(tabs[0].id,{active:true});if(tabs[0].windowId!=null)await chrome.windows.update(tabs[0].windowId,{focused:true});}else if(!tabs.length)await chrome.tabs.create({url:c.canonicalUrl});else throw Error('Multiple matching tabs; choose the existing conversation.');}
function phase(p){if(!p)return 'Ready';if(p.phase==='blocked')return 'Needs review';if(p.reason?.startsWith('reconnect'))return 'Reconnecting';if(isOC(p))return ({idle:'Idle','waiting-send':'Queued',sending:'Starting','waiting-response':'Running '+(PROVIDER_NAMES[providerOf(p)]||'OpenCode'),storing:'Saving reply'})[p.phase]||p.phase||'Unknown';return ({idle:'Idle','waiting-send':'Queued',sending:'Sending','waiting-response':'Waiting for reply',capturing:'Capturing reply',storing:'Saving reply'})[p.phase]||p.phase||'Unknown';}
function match(url){return peers().find(p=>!isOC(p)&&sameConversation(p.url,url));}
function peerFor(r){if(!running())return null;return isCliType(r.type)?peers().find(p=>isOC(p)&&p.id===r.peerId)||null:match(r.url)||null;}
function addRow(url='',type='chatgpt',projectDir='',sessionId=null,workerId=null,model=null){rows.push({key:rowId(),type,url,projectDir,sessionId,workerId,model:model||(isCliType(type)?DEFAULT_MODELS[type]:null),peerId:null});}
function loadSupervisorEntry(entry,url='',peer=null){
  if(entry&&isCliType(entry.type)){sup={type:entry.type,url:'',projectDir:String(entry.projectDir||''),model:String(entry.model||DEFAULT_MODELS[entry.type]||''),sessionId:typeof entry.sessionId==='string'?entry.sessionId:null,workerId:typeof entry.workerId==='string'?entry.workerId:null,peerId:null};}
  else if(entry&&typeof entry==='object'){sup={...emptySupervisor(),type:entry.type==='freebuff'?'freebuff':'chatgpt',url:String(entry.url||url||'')};}
  else if(peer&&isOC(peer)){const type=providerOf(peer);sup={type,url:'',projectDir:String(peer.projectDir||''),model:String(peer.model||DEFAULT_MODELS[type]||''),sessionId:peer.lastJob?.sessionId||peer.sessionId||null,workerId:peer.id||null,peerId:peer.id||null};}
  else sup={...emptySupervisor(),type:peer?.targetId==='freebuff'?'freebuff':'chatgpt',url:String(url||peer?.url||'')};
}
function reconcileSupervisor(){
  const p=state?.supervisor;if(!p)return false;let changed=false;
  if(isOC(p)){
    const type=providerOf(p);
    if(sup.type!==type){sup.type=type;if(!sup.model)sup.model=DEFAULT_MODELS[type]||'';changed=true;}
    if(p.projectDir&&sup.projectDir!==p.projectDir){sup.projectDir=p.projectDir;changed=true;}
    if(p.model&&sup.model!==p.model){sup.model=p.model;changed=true;}
    if(p.id&&sup.workerId!==p.id){sup.workerId=p.id;changed=true;}
    if(p.id&&sup.peerId!==p.id){sup.peerId=p.id;changed=true;}
    const sid=p.lastJob?.sessionId||p.sessionId||null;
    if(sid&&sup.sessionId!==sid){sup.sessionId=sid;changed=true;}
  }else{
    const type=p.targetId==='freebuff'?'freebuff':'chatgpt';
    if(sup.type!==type){sup.type=type;changed=true;}
    if(p.url&&sup.url!==p.url){sup.url=p.url;changed=true;}
    sup.peerId=null;
  }
  return changed;
}
function reconcile(){
  if(!running())return false;let changed=false;
  if(reconcileSupervisor())changed=true;
  for(const p of peers())if(!isOC(p)&&!rows.some(r=>!isCliType(r.type)&&sameConversation(r.url,p.url))){addRow(p.url,p.targetId==='freebuff'?'freebuff':'chatgpt');changed=true;}
  const cliRows=rows.filter(r=>isCliType(r.type)),cliPeers=peers().filter(isOC),liveIds=new Set(cliPeers.map(p=>p.id));
  for(const r of cliRows)if(r.peerId&&!liveIds.has(r.peerId)){r.peerId=null;changed=true;}
  for(const p of cliPeers){
    const type=providerOf(p);
    let r=cliRows.find(x=>x.peerId===p.id);
    if(!r){r=cliRows.find(x=>!x.peerId&&x.type===type)||cliRows.find(x=>!x.peerId);if(!r){r={key:rowId(),type,url:'',projectDir:'',sessionId:null,workerId:null,model:DEFAULT_MODELS[type],peerId:null};rows.push(r);cliRows.push(r);changed=true;}r.peerId=p.id;r.workerId=p.id;r.type=type;if(!r.model)r.model=DEFAULT_MODELS[type];changed=true;}
    else if(p.id&&r.workerId!==p.id){r.workerId=p.id;changed=true;}
    if(p.projectDir&&r.projectDir!==p.projectDir){r.projectDir=p.projectDir;changed=true;}
    const sid=p.lastJob?.sessionId||p.sessionId||null;
    if(sid&&r.sessionId!==sid){r.sessionId=sid;changed=true;}
  }
  return changed;
}
async function browseProject(r){
  const result=await call('opencodePickDirectory',{start:String(r.projectDir||'').trim(),provider:r.type});
  if(result?.path&&result.path!==r.projectDir){r.projectDir=result.path;r.sessionId=null;r.workerId=null;paintRows();save();render();}
}
function paintRows(){const root=$('workers');root.replaceChildren();rows.forEach((r,i)=>{
  const cli=isCliType(r.type);
  const box=document.createElement('div');box.className='worker';box.dataset.workerKind=r.type||'chatgpt';
  const heading=document.createElement('div');heading.className='worker-heading';
  const label=document.createElement('label');label.htmlFor=(cli?'project-':'worker-')+r.key;label.textContent='Worker '+(i+1);
  const type=document.createElement('select');type.className='worker-type';type.id='worker-type-'+r.key;type.dataset.workerType=r.key;type.setAttribute('aria-label',label.textContent+' type');
  for(const [value,text] of [['chatgpt','ChatGPT'],['freebuff','Freebuff'],['opencode','OpenCode'],['kilo','Kilo'],['claude','Claude']]){const option=document.createElement('option');option.value=value;option.textContent=text;type.append(option);}
  type.value=r.type||'chatgpt';
  type.onchange=()=>{r.type=type.value;r.sessionId=null;r.workerId=null;if(isCliType(r.type)&&!r.model)r.model=DEFAULT_MODELS[r.type];if(!running())r.peerId=null;paintRows();save();render();};
  const badge=document.createElement('span');badge.className='worker-state';badge.id='state-'+r.key;
  const remove=document.createElement('button');remove.type='button';remove.className='small';remove.textContent='Remove';remove.dataset.remove=r.key;remove.onclick=()=>{rows=rows.filter(x=>x!==r);if(!rows.length)addRow('','chatgpt');paintRows();save();render();};
  heading.append(label,type,badge,remove);
  const line=document.createElement('div');line.className='line';
  if(cli){
    const input=document.createElement('input');input.type='text';input.id='project-'+r.key;input.dataset.opencodeProject=r.key;input.autocomplete='off';input.placeholder='Absolute project directory path';input.setAttribute('aria-label','Worker '+(i+1)+' project directory');input.value=r.projectDir||'';
    input.oninput=()=>{if(r.projectDir!==input.value){r.sessionId=null;r.workerId=null;}r.projectDir=input.value;save();render();};
    const browse=document.createElement('button');browse.type='button';browse.className='small';browse.textContent='Browse';browse.dataset.browseProject=r.key;browse.onclick=()=>browseProject(r).catch(showError);
    const model=document.createElement('input');model.type='text';model.id='model-'+r.key;model.dataset.cliModel=r.key;model.autocomplete='off';model.placeholder=DEFAULT_MODELS[r.type];model.setAttribute('aria-label','Worker '+(i+1)+' model');model.value=r.model||DEFAULT_MODELS[r.type];
    model.oninput=()=>{r.model=model.value;save();render();};
    line.append(input,browse,model);
  }else{
    const input=document.createElement('input');input.type='url';input.id=label.htmlFor;input.autocomplete='off';input.placeholder='Paste chat URL';input.value=r.url;input.dataset.worker=r.key;
    input.oninput=()=>{r.url=input.value;save();render();};
    const button=document.createElement('button');button.type='button';button.className='small';button.textContent='Open';button.onclick=()=>open(r.url).catch(showError);
    line.append(input,button);
  }
  box.append(heading,line);root.append(box);
});}
function paintSupervisor(){
  const cli=supIsCli();
  $('supervisor-type').value=sup.type;$('supervisor-chat').hidden=cli;$('supervisor-cli').hidden=!cli;
  if(document.activeElement!==$('supervisor'))$('supervisor').value=sup.url||'';
  if(document.activeElement!==$('supervisor-project'))$('supervisor-project').value=sup.projectDir||'';
  if(document.activeElement!==$('supervisor-model'))$('supervisor-model').value=sup.model||(cli?DEFAULT_MODELS[sup.type]:'')||'';
  $('supervisor-model').placeholder=cli?DEFAULT_MODELS[sup.type]:'';
}
function render(){
  const active=running();
  paintSupervisor();
  $('enabled').textContent=enabled?'Enabled':'Disabled';$('enabled').dataset.enabled=String(enabled);
  $('supervisor-type').disabled=!loaded||active||busy;$('supervisor-chat').querySelector('input').disabled=!loaded||active||busy;$('supervisor-project').disabled=!loaded||active||busy;$('supervisor-browse').disabled=!loaded||active||busy;$('supervisor-model').disabled=!loaded||active||busy;
  $('open-supervisor').disabled=!loaded||active||busy||supIsCli();
  const sp=active?state.supervisor:null,sb=$('supervisor-state');
  sb.textContent=sp?phase(sp):supIsCli()?(String(sup.projectDir||'').trim()?(String(sup.model||'').trim()||DEFAULT_MODELS[sup.type]?'Ready':'Set model'):'Choose folder'):classifyUrl(String(sup.url||'').trim()).ok?'Ready':'Paste link';
  sb.dataset.blocked=String(sp?.phase==='blocked');sb.title=sp?.reason||'';
  $('action').textContent=active?'Stop':'Start';$('action').dataset.running=String(active);$('action').disabled=busy||!loaded||(!active&&!enabled);$('add-worker').disabled=busy||!loaded;
  const pending=rows.some(r=>isCliType(r.type)?!r.peerId:(r.url.trim()&&!match(r.url)));
  $('add-worker').textContent=active&&pending?'Add linked Worker(s) to team':'+ Add Worker';
  for(const r of rows){
    const cli=isCliType(r.type);
    const p=active?peerFor(r):null;const badge=$('state-'+r.key),type=document.querySelector('[data-worker-type="'+r.key+'"]');
    const input=cli?document.querySelector('[data-opencode-project="'+r.key+'"]'):$('worker-'+r.key);
    const browse=cli?document.querySelector('[data-browse-project="'+r.key+'"]'):null;
    const model=cli?document.querySelector('[data-cli-model="'+r.key+'"]'):null;
    if(!input||!badge)continue;
    if(type)type.disabled=busy||!loaded||!!p;
    input.disabled=!loaded||busy||!!p;
    if(browse)browse.disabled=!loaded||busy||!!p;
    if(model)model.disabled=!loaded||busy||!!p;
    badge.textContent=p?phase(p):cli?(String(r.projectDir||'').trim()?(String(r.model||'').trim()?'Ready':'Set model'):'Choose folder'):classifyUrl(r.url.trim()).ok?'Ready':'Paste link';
    badge.dataset.blocked=String(p?.phase==='blocked');badge.title=p?.reason||'';
    const remove=document.querySelector('[data-remove="'+r.key+'"]');if(remove)remove.disabled=busy||!!p;
  }
  const req=active?(state.workerRequests||[]):[];$('requests').hidden=!req.length;$('requests').textContent=req.length?'Workers Requested: '+req.map(x=>x.count+(x.reason?' — '+x.reason:'')).join(' · '):'';
  $('status').textContent=active?(req.length?'Workers Requested':state.supervisor?.reason?.startsWith('reconnect')?'Reconnecting':state.supervisor?.phase==='blocked'?'Needs review':state.supervisor?.phase==='idle'?'Running':'Reviewing'):state?.status==='completed'?'Completed':state?.paused?'Paused':state?'Stopped':'Ready';
  $('detail').textContent=active?peers().length+' workers · '+(state.rounds||0)+' replies · '+(state.sends||0)+' verified sends'+(state.reason?' · '+state.reason:''):rows.filter(r=>isCliType(r.type)||classifyUrl(r.url.trim()).ok).length+' workers · '+(enabled?'Ready to start':'Enable Live sends in Settings')+(state?.reason?' · '+state.reason:'');
}
async function refresh(){if(!loaded||busy)return;const token=++refreshToken;const next=await call('relayStatus',taskId?{taskId}:undefined);if(token!==refreshToken||busy)return;state=next;if(reconcile()){paintRows();save();}render();}
async function action(fn){if(busy||!loaded)return;busy=true;++refreshToken;clearError();render();try{await writeTail;state=await fn();reconcile();paintRows();save();await writeTail;}catch(e){showError(e);}finally{busy=false;render();void refresh().catch(showError);}}
$('supervisor-type').onchange=()=>{sup.type=$('supervisor-type').value;sup.sessionId=null;sup.workerId=null;sup.peerId=null;if(supIsCli()&&!sup.model)sup.model=DEFAULT_MODELS[sup.type]||'';paintSupervisor();save();render();};
$('supervisor').oninput=()=>{sup.url=$('supervisor').value;save();render();};
$('supervisor-project').oninput=()=>{if(sup.projectDir!==$('supervisor-project').value){sup.sessionId=null;sup.workerId=null;sup.peerId=null;}sup.projectDir=$('supervisor-project').value;save();render();};
$('supervisor-model').oninput=()=>{sup.model=$('supervisor-model').value;save();render();};
$('supervisor-browse').onclick=async()=>{try{const result=await call('opencodePickDirectory',{start:String(sup.projectDir||'').trim(),provider:sup.type});if(result?.path&&result.path!==sup.projectDir){sup.projectDir=result.path;sup.sessionId=null;sup.workerId=null;sup.peerId=null;paintSupervisor();save();render();}}catch(e){showError(e);}};
$('open-supervisor').onclick=()=>open(sup.url).catch(showError);
$('add-worker').onclick=()=>{if(running()){const pending=rows.filter(r=>isCliType(r.type)?!r.peerId:(r.url.trim()&&!match(r.url)));if(pending.length){void action(()=>call('relayAddWorkers',{workerUrls:pending.map(workerEntry),...(taskId?{taskId}:{})}));return;}}addRow();paintRows();save();render();const last=rows.at(-1);document.querySelector(isCliType(last.type)?'[data-opencode-project="'+last.key+'"]':'[data-worker="'+last.key+'"]')?.focus();};
$('loop').onsubmit=e=>{e.preventDefault();if(!running()&&!supIsCli()&&!classifyUrl(String(sup.url||'').trim()).ok){showError(Error('Enter a valid Supervisor conversation URL.'));return;}const workers=rows.filter(r=>isCliType(r.type)||r.url.trim()).map(workerEntry);const s=supLinks();void action(()=>running()?call('relayStop',taskId?{taskId}:undefined):call('relayStart',{supervisorUrl:s.supervisorUrl,supervisor:s.supervisor,workerUrls:workers,...(taskId?{taskId}:{})}));};

// ---------- task details (task mode only) ----------
function fillBusinessOptions(value){
  const select=$('task-business');
  const names=[...BUSINESSES];if(!names.includes(value))names.push(value);
  select.replaceChildren();
  for(const name of names){const o=document.createElement('option');o.value=name;o.textContent=name;select.append(o);}
  select.append(Object.assign(document.createElement('option'),{value:'__custom__',textContent:'Custom…'}));
  if(BUSINESSES.includes(value)){select.value=value;$('task-business-custom').hidden=true;}
  else{select.value='__custom__';$('task-business-custom').hidden=false;$('task-business-custom').value=value||'';}
}
function renderLog(task){
  const list=$('activity-log');if(!list)return;list.replaceChildren();
  for(const entry of task?.log||[]){
    const li=document.createElement('li');
    const when=new Date(entry.at).toLocaleTimeString();li.textContent=when+' · '+entry.msg;list.append(li);
  }
  if(!(task?.log||[]).length){const li=document.createElement('li');li.textContent='No activity yet.';list.append(li);}
}
async function refreshTaskDetails(){if(!taskId||!loaded)return;try{const task=await call('agentTaskGet',{taskId});if(!task)return;taskMeta=task;$('task-title').textContent=task.name;renderLog(task);}catch{}}
if(taskId){
  $('back-dashboard').hidden=false;
  $('task-meta').hidden=false;
  $('activity').hidden=false;
  $('task-title').textContent='Task';
  $('task-name').oninput=()=>{const name=$('task-name').value;saveMeta({name});if(name.trim())$('task-title').textContent=name;};
  $('task-business').onchange=()=>{
    const select=$('task-business');
    if(select.value==='__custom__'){$('task-business-custom').hidden=false;$('task-business-custom').focus();if($('task-business-custom').value.trim())saveMeta({business:$('task-business-custom').value.trim()});}
    else{$('task-business-custom').hidden=true;saveMeta({business:select.value});}
  };
  $('task-business-custom').oninput=()=>{const v=$('task-business-custom').value.trim();if(v)saveMeta({business:v});};
  $('task-priority').onchange=()=>saveMeta({priority:$('task-priority').value});
  $('task-notes').oninput=()=>saveMeta({notes:$('task-notes').value});
  $('duplicate-task').onclick=async()=>{if(busy)return;busy=true;clearError();try{await writeTail;const copy=await call('agentTaskDuplicate',{taskId});location.href='agent-loop.html?task='+encodeURIComponent(copy.id);}catch(e){showError(e);busy=false;}};
  $('archive-task').onclick=async()=>{if(busy)return;busy=true;clearError();try{await writeTail;await call('agentTaskArchive',{taskId});location.href='agent-loops.html';}catch(e){showError(e);busy=false;}};
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area!=='local')return;
    if(changes['settings']) {enabled=!!changes.settings.newValue?.liveEnabled;render();}
    if(changes[TASKS_KEY]){void refreshTaskDetails();}
    else if(Object.keys(changes).some(k=>k.startsWith('agentLoop.run.')))void refresh().catch(showError);
  });
  (async()=>{try{
    const data=await chrome.storage.local.get(['settings']);enabled=!!data.settings?.liveEnabled;
    const task=await call('agentTaskGet',{taskId});
    if(!task)throw Error('Task not found.');
    taskMeta=task;
    $('task-title').textContent=task.name;$('task-name').value=task.name;
    fillBusinessOptions(task.business||BUSINESSES[0]);
    $('task-priority').value=['low','normal','high'].includes(task.priority)?task.priority:'normal';
    $('task-notes').value=task.notes||'';
    renderLog(task);
    loadSupervisorEntry(task.links?.supervisor,task.links?.supervisorUrl||'',state?.supervisor);
    const stored=task.links?.workers||[];
    if(stored.length)for(const w of stored){const type=isCliType(w.type)?w.type:(w.type==='freebuff'?'freebuff':'chatgpt');addRow(isCliType(type)?'':String(w.url||''),type,isCliType(type)?String(w.projectDir||''):'',isCliType(type)&&typeof w.sessionId==='string'?w.sessionId:null,isCliType(type)&&typeof w.workerId==='string'?w.workerId:null,isCliType(type)&&typeof w.model==='string'?w.model:null);}
    if(!rows.length)addRow();
    state=await call('relayStatus',{taskId});
    const changed=reconcile();loaded=true;paintSupervisor();paintRows();if(changed)save();render();void refresh().catch(showError);
  }catch(e){showError(e);}})();
}else{
  chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes['agentLoop.v2'])void refresh().catch(showError);if(area==='local'&&changes.settings){enabled=!!changes.settings.newValue?.liveEnabled;render();}});
  chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&Object.keys(changes).some(k=>k.startsWith('agentLoop.run.')))void refresh().catch(showError);});
  (async()=>{try{const data=await chrome.storage.local.get([KEY,'settings']);enabled=!!data.settings?.liveEnabled;state=await call('relayStatus');const config=data[KEY];
    loadSupervisorEntry(config?.supervisor,config?.supervisorUrl||state?.supervisor?.url||'',state?.supervisor);
    const stored=config?.workers|| (config?.workerUrls||[]).map(url=>({type:'chatgpt',url}));
    if(stored.length)for(const w of stored){const type=isCliType(w.type)?w.type:(w.type==='freebuff'?'freebuff':'chatgpt');addRow(isCliType(type)?'':String(w.url||''),type,isCliType(type)?String(w.projectDir||''):'',isCliType(type)&&typeof w.sessionId==='string'?w.sessionId:null,isCliType(type)&&typeof w.workerId==='string'?w.workerId:null,isCliType(type)&&typeof w.model==='string'?w.model:null);}
    else for(const p of peers()){const type=isOC(p)?providerOf(p):(p.targetId==='freebuff'?'freebuff':'chatgpt');addRow(isOC(p)?'':p.url,type,isOC(p)?String(p.projectDir||''):'',isOC(p)&&typeof p.sessionId==='string'?p.sessionId:null,isOC(p)&&typeof p.id==='string'?p.id:null,isOC(p)&&typeof p.model==='string'?p.model:null);}
    if(!rows.length)addRow();
    const changed=reconcile();loaded=true;paintSupervisor();paintRows();if(changed)save();render();void refresh().catch(showError);
  }catch(e){showError(e);}})();
}
