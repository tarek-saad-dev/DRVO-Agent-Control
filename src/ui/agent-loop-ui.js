import {classifyUrl,sameConversation} from '../lib/policy.js';
const $=id=>document.getElementById(id);
const KEY='agentLoop.links';
const CLI_TYPES=['opencode','kilo'];
const DEFAULT_MODELS={opencode:'opencode/deepseek-v4.1-flash-free',kilo:'kilo/upstage/solar-mini-4-5-free'};
let state=null,busy=false,loaded=false,enabled=false,rows=[],writeTail=Promise.resolve(),refreshToken=0;
const running=()=>state?.status==='running';
const peers=()=>state?.workers|| (state?.worker?[state.worker]:[]);
const isCliType=t=>CLI_TYPES.includes(t);
const isOC=p=>isCliType(p?.targetId)||isCliType(p?.type);
const providerOf=p=>p?.targetId==='kilo'||p?.type==='kilo'?'kilo':'opencode';
const rowId=()=>crypto.randomUUID();
async function call(type,args={}){const r=await chrome.runtime.sendMessage({type,...args});if(!r?.ok)throw Error(r?.error||'DRVO is not available.');return r.data;}
function workerEntry(r){
  if(isCliType(r.type)){const entry={type:r.type,projectDir:String(r.projectDir||'').trim(),model:String(r.model||DEFAULT_MODELS[r.type]||'').trim()};if(r.sessionId)entry.sessionId=r.sessionId;if(r.workerId)entry.workerId=r.workerId;return entry;}
  return r.url.trim();
}
function save(){if(!loaded)return;const value={supervisorUrl:$('supervisor').value,workers:rows.map(r=>isCliType(r.type)
  ? {type:r.type,url:'',projectDir:r.projectDir||'',model:r.model||DEFAULT_MODELS[r.type],...(r.sessionId?{sessionId:r.sessionId}:{}),...(r.workerId?{workerId:r.workerId}:{})}
  : {type:r.type||'chatgpt',url:r.url}),workerUrls:rows.filter(r=>!isCliType(r.type)&&r.url).map(r=>r.url)};writeTail=writeTail.catch(()=>{}).then(()=>chrome.storage.local.set({[KEY]:value}));writeTail.catch(showError);}
function showError(e){$('error').hidden=false;$('error').textContent=String(e?.message||e);}
function clearError(){$('error').hidden=true;}
async function open(url){const c=classifyUrl(url.trim());if(!c.ok)throw Error('Enter a valid conversation URL.');const tabs=(await chrome.tabs.query({})).filter(t=>sameConversation(t.pendingUrl||t.url||'',c.canonicalUrl));if(tabs.length===1){await chrome.tabs.update(tabs[0].id,{active:true});if(tabs[0].windowId!=null)await chrome.windows.update(tabs[0].windowId,{focused:true});}else if(!tabs.length)await chrome.tabs.create({url:c.canonicalUrl});else throw Error('Multiple matching tabs; choose the existing conversation.');}
function phase(p){if(!p)return 'Ready';if(p.phase==='blocked')return 'Needs review';if(p.reason?.startsWith('reconnect'))return 'Reconnecting';if(isOC(p))return ({idle:'Idle','waiting-send':'Queued',sending:'Starting','waiting-response':'Running '+(providerOf(p)==='kilo'?'Kilo':'OpenCode'),storing:'Saving reply'})[p.phase]||p.phase||'Unknown';return ({idle:'Idle','waiting-send':'Queued',sending:'Sending','waiting-response':'Waiting for reply',capturing:'Capturing reply',storing:'Saving reply'})[p.phase]||p.phase||'Unknown';}
function match(url){return peers().find(p=>!isOC(p)&&sameConversation(p.url,url));}
function peerFor(r){if(!running())return null;return isCliType(r.type)?peers().find(p=>isOC(p)&&p.id===r.peerId)||null:match(r.url)||null;}
function addRow(url='',type='chatgpt',projectDir='',sessionId=null,workerId=null,model=null){rows.push({key:rowId(),type,url,projectDir,sessionId,workerId,model:model||(isCliType(type)?DEFAULT_MODELS[type]:null),peerId:null});}
function reconcile(){
  if(!running())return false;let changed=false;
  if(state.supervisor?.url&&$('supervisor').value!==state.supervisor.url){$('supervisor').value=state.supervisor.url;changed=true;}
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
  for(const [value,text] of [['chatgpt','ChatGPT'],['freebuff','Freebuff'],['opencode','OpenCode'],['kilo','Kilo']]){const option=document.createElement('option');option.value=value;option.textContent=text;type.append(option);}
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
function render(){
  const active=running();
  $('enabled').textContent=enabled?'Enabled':'Disabled';$('enabled').dataset.enabled=String(enabled);
  $('supervisor').disabled=!loaded||active||busy;$('action').textContent=active?'Stop':'Start';$('action').dataset.running=String(active);$('action').disabled=busy||!loaded||(!active&&!enabled);$('add-worker').disabled=busy||!loaded;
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
  $('status').textContent=active?(req.length?'Workers Requested':state.supervisor?.reason?.startsWith('reconnect')?'Reconnecting':state.supervisor?.phase==='blocked'?'Needs review':state.supervisor?.phase==='idle'?'Running':'Reviewing'):state?.status==='completed'?'Completed':state?'Stopped':'Ready';
  $('detail').textContent=active?peers().length+' workers · '+(state.rounds||0)+' replies · '+(state.sends||0)+' verified sends'+(state.reason?' · '+state.reason:''):rows.filter(r=>isCliType(r.type)||classifyUrl(r.url.trim()).ok).length+' workers · '+(enabled?'Ready to start':'Enable Live sends in Settings')+(state?.reason?' · '+state.reason:'');
}
async function refresh(){if(!loaded||busy)return;const token=++refreshToken;const next=await call('relayStatus');if(token!==refreshToken||busy)return;state=next;if(reconcile()){paintRows();save();}render();}
async function action(fn){if(busy||!loaded)return;busy=true;++refreshToken;clearError();render();try{await writeTail;state=await fn();reconcile();paintRows();save();await writeTail;}catch(e){showError(e);}finally{busy=false;render();void refresh().catch(showError);}}
$('supervisor').oninput=()=>{save();render();};$('open-supervisor').onclick=()=>open($('supervisor').value).catch(showError);
$('add-worker').onclick=()=>{if(running()){const pending=rows.filter(r=>isCliType(r.type)?!r.peerId:(r.url.trim()&&!match(r.url)));if(pending.length){void action(()=>call('relayAddWorkers',{workerUrls:pending.map(workerEntry)}));return;}}addRow();paintRows();save();render();const last=rows.at(-1);document.querySelector(isCliType(last.type)?'[data-opencode-project="'+last.key+'"]':'[data-worker="'+last.key+'"]')?.focus();};
$('loop').onsubmit=e=>{e.preventDefault();const workers=rows.filter(r=>isCliType(r.type)||r.url.trim()).map(workerEntry);void action(()=>running()?call('relayStop'):call('relayStart',{supervisorUrl:$('supervisor').value.trim(),workerUrls:workers}));};
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes['agentLoop.v2'])void refresh().catch(showError);if(area==='local'&&changes.settings){enabled=!!changes.settings.newValue?.liveEnabled;render();}});
(async()=>{try{const data=await chrome.storage.local.get([KEY,'settings']);enabled=!!data.settings?.liveEnabled;state=await call('relayStatus');const config=data[KEY];
  $('supervisor').value=config?.supervisorUrl||state?.supervisor?.url||'';
  const stored=config?.workers|| (config?.workerUrls||[]).map(url=>({type:'chatgpt',url}));
  if(stored.length)for(const w of stored){const type=isCliType(w.type)?w.type:(w.type==='freebuff'?'freebuff':'chatgpt');addRow(isCliType(type)?'':String(w.url||''),type,isCliType(type)?String(w.projectDir||''):'',isCliType(type)&&typeof w.sessionId==='string'?w.sessionId:null,isCliType(type)&&typeof w.workerId==='string'?w.workerId:null,isCliType(type)&&typeof w.model==='string'?w.model:null);}
  else for(const p of peers()){const type=isOC(p)?providerOf(p):(p.targetId==='freebuff'?'freebuff':'chatgpt');addRow(isOC(p)?'':p.url,type,isOC(p)?String(p.projectDir||''):'',isOC(p)&&typeof p.sessionId==='string'?p.sessionId:null,isOC(p)&&typeof p.id==='string'?p.id:null,isOC(p)&&typeof p.model==='string'?p.model:null);}
  if(!rows.length)addRow();
  const changed=reconcile();loaded=true;paintRows();if(changed)save();render();void refresh().catch(showError);
}catch(e){showError(e);}})();
