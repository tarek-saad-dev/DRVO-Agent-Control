// Read-only signed-release discovery; no pairing, command, download, signing or installation.
export const UPDATE_CENTER_URL = 'http://127.0.0.1:47321/#/updates';
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
function newer(a,b) {
  if (!VERSION.test(a || '') || !VERSION.test(b || '')) return false;
  const x=a.split('.').map(Number), y=b.split('.').map(Number);
  for(let i=0;i<3;i++) if(x[i]!==y[i]) return x[i]>y[i];
  return false;
}
export function updateNoticeLabel(notice,running) {
  const e=notice?.extension;
  if(!e||!VERSION.test(e.available||'')||notice.latest!=='v'+e.available||!VERSION.test(running||''))
    return {label:'Updates',available:false,title:'Open local Update Center; update status unavailable or no approved release.'};
  if(newer(e.installed,running)) return {label:'Reload v'+e.installed,available:true,title:'A verified package is installed on disk. Open Update Center; reload Chrome when idle.'};
  if(newer(e.available,running)&&e.update===true)
    return {label:'Update v'+e.available,available:true,title:'A signed update is available. Open local Update Center.'};
  return {label:'Updates',available:false,title:'Open local Update Center.'};
}
export async function getUpdateNotice({ storage = chrome.storage.local, request = fetch, refresh = false } = {}) {
  try {
    const { backendToken } = await storage.get('backendToken');
    if(typeof backendToken!=='string'||backendToken.length<32)return null;
    const res=await request('http://127.0.0.1:47321/updates/extension'+(refresh===true?'?refresh=1':''),{
      method:'GET',headers:{'X-DRVO-Token':backendToken},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30_000)
    });
    if(!res.ok)return null;
    return await res.json();
  } catch { return null; }
}
