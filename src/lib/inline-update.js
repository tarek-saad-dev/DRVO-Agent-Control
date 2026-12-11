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
