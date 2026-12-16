import {classifyUrl,sameConversation} from '../lib/policy.js';
const $=id=>document.getElementById(id);
const KEY='agentLoop.links';
let state=null,busy=false,loaded=false,enabled=false,rows=[],writeTail=Promise.resolve(),refreshToken=0;
const running=()=>state?.status==='running';
const peers=()=>state?.workers|| (state?.worker?[state.worker]:[]);
const isOC=p=>p?.targetId==='opencode'||p?.type==='opencode';
const rowId=()=>crypto.randomUUID();
async function call(type,args={}){const r=await chrome.runtime.sendMessage({type,...args});if(!r?.ok)throw Error(r?.error||'DRVO is not available.');return r.data;}
function save(){if(!loaded)return;const value={supervisorUrl:$('supervisor').value,workers:rows.map(r=>({type:r.type||'chatgpt',url:r.type==='opencode'?'':r.url})),workerUrls:rows.filter(r=>r.type!=='opencode'&&r.url).map(r=>r.url)};writeTail=writeTail.catch(()=>{}).then(()=>chrome.storage.local.set({[KEY]:value}));writeTail.catch(showError);}
function showError(e){$('error').hidden=false;$('error').textContent=String(e?.message||e);}
function clearError(){$('error').hidden=true;}
async function open(url){const c=classifyUrl(url.trim());if(!c.ok)throw Error('Enter a valid conversation URL.');const tabs=(await chrome.tabs.query({})).filter(t=>sameConversation(t.pendingUrl||t.url||'',c.canonicalUrl));if(tabs.length===1){await chrome.tabs.update(tabs[0].id,{active:true});if(tabs[0].windowId!=null)await chrome.windows.update(tabs[0].windowId,{focused:true});}else if(!tabs.length)await chrome.tabs.create({url:c.canonicalUrl});else throw Error('Multiple matching tabs; choose the existing conversation.');}
function phase(p){if(!p)return 'Ready';if(p.phase==='blocked')return 'Needs review';if(p.reason?.startsWith('reconnect'))return 'Reconnecting';if(isOC(p))return ({idle:'Idle','waiting-send':'Queued',sending:'Starting','waiting-response':'Running OpenCode',storing:'Saving reply'})[p.phase]||p.phase||'Unknown';return ({idle:'Idle','waiting-send':'Queued',sending:'Sending','waiting-response':'Waiting for reply',capturing:'Capturing reply',storing:'Saving reply'})[p.phase]||p.phase||'Unknown';}
function match(url){return peers().find(p=>!isOC(p)&&sameConversation(p.url,url));}
function peerFor(r){if(!running())return null;return r.type==='opencode'?peers().find(p=>isOC(p)&&p.id===r.peerId)||null:match(r.url)||null;}
function addRow(url='',type='chatgpt'){rows.push({key:rowId(),type,url,peerId:null});}
function reconcile(){
  if(!running())return false;let changed=false;
  if(state.supervisor?.url&&$('supervisor').value!==state.supervisor.url){$('supervisor').value=state.supervisor.url;changed=true;}
  for(const p of peers())if(!isOC(p)&&!rows.some(r=>r.type!=='opencode'&&sameConversation(r.url,p.url))){addRow(p.url);changed=true;}
  const ocRows=rows.filter(r=>r.type==='opencode'),ocPeers=peers().filter(isOC),liveIds=new Set(ocPeers.map(p=>p.id));
  for(const r of ocRows)if(r.peerId&&!liveIds.has(r.peerId)){r.peerId=null;changed=true;}
  const claimed=new Set(ocRows.filter(r=>r.peerId).map(r=>r.peerId));
  for(const p of ocPeers){if(claimed.has(p.id))continue;let r=ocRows.find(x=>!x.peerId);if(!r){r={key:rowId(),type:'opencode',url:'',peerId:null};rows.push(r);ocRows.push(r);changed=true;}r.peerId=p.id;claimed.add(p.id);changed=true;}
  return changed;
}
function paintRows(){const root=$('workers');root.replaceChildren();rows.forEach((r,i)=>{
  const box=document.createElement('div');box.className='worker';box.dataset.workerKind=r.type||'chatgpt';
  const heading=document.createElement('div');heading.className='worker-heading';
  const label=document.createElement('label');label.htmlFor='worker-'+r.key;label.textContent='Worker '+(i+1);
  const type=document.createElement('select');type.className='worker-type';type.id='worker-type-'+r.key;type.dataset.workerType=r.key;type.setAttribute('aria-label',label.textContent+' type');
  for(const [value,text] of [['chatgpt','ChatGPT'],['opencode','OpenCode']]){const option=document.createElement('option');option.value=value;option.textContent=text;type.append(option);}
  type.value=r.type||'chatgpt';
  type.onchange=()=>{r.type=type.value;if(!running())r.peerId=null;paintRows();save();render();};
  const badge=document.createElement('span');badge.className='worker-state';badge.id='state-'+r.key;
  const remove=document.createElement('button');remove.type='button';remove.className='small';remove.textContent='Remove';remove.dataset.remove=r.key;remove.onclick=()=>{rows=rows.filter(x=>x!==r);if(!rows.length)addRow('','chatgpt');paintRows();save();render();};
  heading.append(label,type,badge,remove);
  const line=document.createElement('div');line.className='line';const input=document.createElement('input');input.type='url';input.id=label.htmlFor;input.autocomplete='off';input.placeholder=r.type==='opencode'?'Local OpenCode CLI worker':'Paste chat URL';input.value=r.type==='opencode'?'':r.url;
  if(r.type!=='opencode')input.dataset.worker=r.key;
  input.oninput=()=>{r.url=input.value;save();render();};
  const button=document.createElement('button');button.type='button';button.className='small';button.textContent='Open';button.onclick=()=>open(r.url).catch(showError);
  if(r.type==='opencode'){line.hidden=true;}
  line.append(input,button);box.append(heading,line);root.append(box);
});}
function render(){
  const active=running();
  $('enabled').textContent=enabled?'Enabled':'Disabled';$('enabled').dataset.enabled=String(enabled);
  $('supervisor').disabled=!loaded||active||busy;$('action').textContent=active?'Stop':'Start';$('action').dataset.running=String(active);$('action').disabled=busy||!loaded||(!active&&!enabled);$('add-worker').disabled=busy||!loaded;
  const pending=rows.some(r=>r.type==='opencode'?!r.peerId:(r.url.trim()&&!match(r.url)));
  $('add-worker').textContent=active&&pending?'Add linked Worker(s) to team':'+ Add Worker';
  for(const r of rows){
    const p=active?peerFor(r):null;const input=$('worker-'+r.key),badge=$('state-'+r.key),type=document.querySelector('[data-worker-type="'+r.key+'"]');
    if(!input||!badge)continue;
    if(type)type.disabled=busy||!loaded||!!p;
    input.disabled=!loaded||busy||!!p||r.type==='opencode';
    badge.textContent=p?phase(p):r.type==='opencode'?'Ready':classifyUrl(r.url.trim()).ok?'Ready':'Paste link';
    badge.dataset.blocked=String(p?.phase==='blocked');badge.title=p?.reason||'';
    const remove=document.querySelector('[data-remove="'+r.key+'"]');if(remove)remove.disabled=busy||!!p;
  }
  const req=active?(state.workerRequests||[]):[];$('requests').hidden=!req.length;$('requests').textContent=req.length?'Workers Requested: '+req.map(x=>x.count+(x.reason?' — '+x.reason:'')).join(' · '):'';
  $('status').textContent=active?(req.length?'Workers Requested':state.supervisor?.reason?.startsWith('reconnect')?'Reconnecting':state.supervisor?.phase==='blocked'?'Needs review':state.supervisor?.phase==='idle'?'Running':'Reviewing'):state?.status==='completed'?'Completed':state?'Stopped':'Ready';
  $('detail').textContent=active?peers().length+' workers · '+(state.rounds||0)+' replies · '+(state.sends||0)+' verified sends'+(state.reason?' · '+state.reason:''):rows.filter(r=>r.type==='opencode'||classifyUrl(r.url.trim()).ok).length+' workers · '+(enabled?'Ready to start':'Enable Live sends in Settings')+(state?.reason?' · '+state.reason:'');
}
async function refresh(){if(!loaded||busy)return;const token=++refreshToken;const next=await call('relayStatus');if(token!==refreshToken||busy)return;state=next;if(reconcile()){paintRows();save();}render();}
async function action(fn){if(busy||!loaded)return;busy=true;++refreshToken;clearError();render();try{await writeTail;state=await fn();reconcile();paintRows();save();await writeTail;}catch(e){showError(e);}finally{busy=false;render();void refresh().catch(showError);}}
$('supervisor').oninput=()=>{save();render();};$('open-supervisor').onclick=()=>open($('supervisor').value).catch(showError);
$('add-worker').onclick=()=>{if(running()){const pending=rows.filter(r=>r.type==='opencode'?!r.peerId:(r.url.trim()&&!match(r.url)));if(pending.length){void action(()=>call('relayAddWorkers',{workerUrls:pending.map(r=>r.type==='opencode'?{type:'opencode'}:r.url.trim())}));return;}}addRow();paintRows();save();render();const last=rows.at(-1);$(last.type==='opencode'?'worker-type-'+last.key:'worker-'+last.key)?.focus();};
$('loop').onsubmit=e=>{e.preventDefault();const workers=rows.filter(r=>r.type==='opencode'||r.url.trim()).map(r=>r.type==='opencode'?{type:'opencode'}:r.url.trim());void action(()=>running()?call('relayStop'):call('relayStart',{supervisorUrl:$('supervisor').value.trim(),workerUrls:workers}));};
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes['agentLoop.v2'])void refresh().catch(showError);if(area==='local'&&changes.settings){enabled=!!changes.settings.newValue?.liveEnabled;render();}});
(async()=>{try{const data=await chrome.storage.local.get([KEY,'settings']);enabled=!!data.settings?.liveEnabled;state=await call('relayStatus');const config=data[KEY];
  $('supervisor').value=config?.supervisorUrl||state?.supervisor?.url||'';
  const stored=config?.workers|| (config?.workerUrls||[]).map(url=>({type:'chatgpt',url}));
  if(stored.length)for(const w of stored)addRow(w.type==='opencode'?'':String(w.url||''),w.type==='opencode'?'opencode':'chatgpt');
  else for(const p of peers())addRow(isOC(p)?'':p.url,isOC(p)?'opencode':'chatgpt');
  if(!rows.length)addRow();
  const changed=reconcile();loaded=true;paintRows();if(changed)save();render();void refresh().catch(showError);
}catch(e){showError(e);}})();
