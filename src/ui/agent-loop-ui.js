const $=id=>document.getElementById(id);
let state=null,busy=false;
async function call(type,args={}){
  const r=await chrome.runtime.sendMessage({type,...args});
  if(!r?.ok)throw Error(r?.error||'DRVO is not available.');
  return r.data;
}
function render(r){
  state=r;
  const running=r?.status==='running';
  $('action').textContent=running?'Stop':'Start';
  $('action').dataset.running=String(running);
  $('action').disabled=busy;
  $('supervisor').disabled=$('worker').disabled=running||busy;
  if(r?.supervisor?.url&&(!$('supervisor').value||running))$('supervisor').value=r.supervisor.url;
  if(r?.worker?.url&&(!$('worker').value||running))$('worker').value=r.worker.url;
  const who=r?.next==='supervisor'?'Supervisor':'Worker';
  $('status').textContent=running?({ 'waiting-send':'Waiting to send to '+who,
    sending:'Sending to '+who,'waiting-response':'Waiting for '+who+' reply',
    capturing:'Saving '+who+' reply' }[r.phase]||'Running'):r?.status==='completed'?'Completed':r?'Stopped':'Ready';
  $('detail').textContent=r?(running?'Messages verified: '+r.sends+' · Worker replies: '+r.rounds:
    (r.reason||'Stopped')+' · Messages verified: '+r.sends):'Live sends must be enabled in Settings. Start authorizes the loop between these two chats.';
}
$('loop').addEventListener('submit',async e=>{
  e.preventDefault();if(busy)return;busy=true;render(state);
  let error=null;
  try{render(await (state?.status==='running'?call('relayStop'):call('relayStart',{
    supervisorUrl:$('supervisor').value.trim(),workerUrl:$('worker').value.trim()})));}
  catch(e){error=e.message;}
  finally{busy=false;render(state);if(error){$('status').textContent='Action blocked';$('detail').textContent=error;}}
});
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='session'&&changes.agentLoop)render(changes.agentLoop.newValue||null);
});
call('relayStatus').then(render).catch(e=>{$('status').textContent='Unavailable';$('detail').textContent=e.message;});
