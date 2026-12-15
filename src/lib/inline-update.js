// Local signed update transport and maintenance checks; never starts or sends an agent command.
export const HOLD_KEY = 'inlineUpdateHold';
export function updateIsIdle({engineBusy,orch,runs,inflight}) {
  return !engineBusy && !Object.keys(inflight || {}).length && !!orch &&
    orch.run !== 'running' && !Object.values(orch.tasks || {}).some(t=>['sending','dispatching'].includes(t.status)) &&
    !Object.values(runs || {}).some(r=>['running','paused'].includes(r.status));
}
export async function extensionUpdateJob(body, { storage = chrome.storage.local, request = fetch } = {}) {
  const { backendToken } = await storage.get('backendToken');
  if(typeof backendToken !== 'string' || backendToken.length < 32) throw Error('Local backend is not paired.');
  const init = {method:body?'POST':'GET',headers:{'X-DRVO-Token':backendToken},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10_000)};
  if(body){init.headers['Content-Type']='application/json';init.body=JSON.stringify(body);}
  const res=await request('http://127.0.0.1:47321/updates/extension/job',init);
  if(!res.ok) throw Error('Local update service unavailable or busy ('+res.status+').');
  return res.json();
}
export function holdForVersion(hold, version) { return hold?.version === version ? hold : null; }

export const WORKSPACE_PATH = 'src/ui/sidepanel.html?view=workspace';

// Legacy v0.6.12 already records the target and the local maintenance hold before
// reload. Use that evidence once for migration; new releases mark explicit Apply.
export function shouldReopenWorkspace({pending,hold,running,healthy,now=Date.now()}) {
  if(!healthy || !pending || pending.to!==running || pending.from===running) return false;
  if(pending.reopenWorkspace===true && Number.isFinite(pending.reopenAt)) {
    const age=now-pending.reopenAt;
    return age>=0 && age<=10*60_000;
  }
  return pending.from==='0.6.12' && running==='0.6.13' && hold?.version===pending.from;
}

export async function openWorkspaceWindow({runtime=chrome.runtime,windows=chrome.windows}={}) {
  const url=runtime.getURL(WORKSPACE_PATH);
  // MV3 Chrome 116+ exposes our own extension contexts without tabs permission.
  const contexts=await runtime.getContexts({contextTypes:['TAB'],documentUrls:[url]});
  const existing=contexts.find(c=>c.windowId>=0);
  if(existing) {
    await windows.update(existing.windowId,{focused:true});
    return;
  }
  await windows.create({url,type:'popup',width:1440,height:900});
}

// Automatic installs only advance to a newer approved version; never retry an
// uncertain/failed attempt for the same release. Manual rollback pauses automation.
export const AUTO_UPDATE_KEY = 'automaticExtensionUpdate';
export const AUTO_ATTEMPT_KEY = 'automaticExtensionAttempt';
export function autoUpdateTarget(notice,running,attempt) {
  const e=notice?.extension;
  const newer=(a,b)=>{
    if(!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(a||'')||!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(b||''))return false;
    const x=a.split('.').map(Number),y=b.split('.').map(Number);
    for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i];
    return false;
  };
  return e?.update===true && e.installed===running && notice.latest==='v'+e.available &&
    newer(e.available,running) && attempt?.target!==e.available ? e.available : null;
}
