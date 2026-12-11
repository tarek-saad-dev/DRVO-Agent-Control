// Trusted signer only. No approval from branch contents, workflow bot, PR body or arbitrary URL.
import { publishUnified, selectRun } from './publish-unified-release.mjs';
import { REPO, COMMIT, VERSION, github } from './update-release.mjs';
import { writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const OWNER_ID = 241674641;
const OWNER_LOGIN = 'tarek-saad-dev';
const BUILD = '/actions/workflows/build-runtime-artifacts.yml/runs?branch=main&event=push&per_page=50';
const api = async (request, suffix) => JSON.parse(await request(['api','repos/'+REPO+suffix]));
const assert = (ok,msg) => { if (!ok) throw Error(msg); };
const digest = /^sha256:[a-f0-9]{64}$/;
export function approvalText(candidate, artifacts) {
  const names=['drvo-platform-neutral','drvo-windows-backend'];
  assert(VERSION.test(candidate.version) && COMMIT.test(candidate.commit) && Number.isSafeInteger(candidate.buildId),'Invalid release identity.');
  assert(Array.isArray(artifacts) && artifacts.length===2,'Invalid artifact list.');
  const fields=names.map(name=>{
    const a=artifacts.find(x=>x.name===name);
    assert(a && !a.expired && Number.isSafeInteger(a.id) && digest.test(a.digest||'') &&
      a.workflow_run?.id===candidate.buildId && a.workflow_run?.head_sha===candidate.commit &&
      a.workflow_run?.head_branch==='main','Invalid approved artifact.');
    return a.id+':'+a.digest;
  });
  return ['DRVO-RELEASE-APPROVED','v'+candidate.version,candidate.commit,candidate.buildId,...fields].join(' ');
}
export function isOwnerApproval(comment, body, mergedAt, builtAt) {
  return comment?.user?.id===OWNER_ID && comment.user.login===OWNER_LOGIN &&
    comment.user.type==='User' && comment.author_association==='OWNER' &&
    comment.body===body && comment.created_at===comment.updated_at &&
    Number.isFinite(Date.parse(comment.created_at)) &&
    Number.isFinite(Date.parse(mergedAt)) && Number.isFinite(Date.parse(builtAt)) &&
    Date.parse(comment.created_at)>=Math.max(Date.parse(mergedAt),Date.parse(builtAt));
}
export async function findApproval(candidate, request=github) {
  const prs=await api(request,'/commits/'+candidate.commit+'/pulls?per_page=100');
  const matches=prs.filter(p=>p.merge_commit_sha===candidate.commit && p.merged_at &&
    p.base?.ref==='main' && p.base?.repo?.full_name===REPO);
  assert(matches.length===1,'Exact merged main PR not found.');
  const pr=matches[0];
  const run=await api(request,'/actions/runs/'+candidate.buildId);
  selectRun([run],candidate.commit);
  assert(run.id===candidate.buildId,'Build identity changed.');
  const data=await api(request,'/actions/runs/'+candidate.buildId+'/artifacts?per_page=100');
  assert(data.total_count===2,'Unexpected build artifact count.');
  const body=approvalText(candidate,data.artifacts);
  const comments=await api(request,'/issues/'+pr.number+'/comments?per_page=100');
  const approved=comments.find(c=>isOwnerApproval(c,body,pr.merged_at,run.updated_at));
  return { pr:pr.number, body, receipt:approved?.id??null };
}
export async function ownerTick({keyFile, publish=false, request=github, publisher=publishUnified}={}) {
  const runs=(await api(request,BUILD)).workflow_runs;
  assert(Array.isArray(runs),'Cannot resolve latest build.');
  const latest=runs[0];
  if (!latest || latest.status!=='completed' || latest.conclusion!=='success') return {state:'awaiting-successful-build'};
  const commit=latest.head_sha;
  selectRun(runs,commit);
  const candidate=await publisher({approvedCommit:commit,publish:false,request});
  if(candidate.state==='already-published') return candidate;
  const approval=await findApproval(candidate,request);
  if(!approval.receipt) return {...candidate,state:'awaiting-owner-approval',pr:approval.pr};
  if(!publish) return {...candidate,state:'ready-to-sign',pr:approval.pr};
  // Recheck the identical owner receipt and artifact IDs/digests at each sensitive boundary.
  const authorizeCandidate=async c=>{
    const next=await findApproval(c,request);
    assert(c.commit===candidate.commit && c.buildId===candidate.buildId && next.pr===approval.pr &&
      next.receipt===approval.receipt && next.body===approval.body,'Approval changed; stop publication.');
  };
  return publisher({approvedCommit:commit,keyFile,publish:true,authorizeCandidate});
}
async function statusFile(file, value) {
  if(!file) return;
  await mkdir(path.dirname(file),{recursive:true});
  const tmp=file+'.tmp';
  await writeFile(tmp,JSON.stringify({...value,checkedAt:new Date().toISOString()}));
  await rename(tmp,file);
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [mode,keyFile,status,extra]=process.argv.slice(2);
  let result;
  try{
    assert(!extra && (mode==='check'&&!keyFile || mode==='publish'&&path.isAbsolute(keyFile||'')&&path.isAbsolute(status||'')),'Invalid owner publisher arguments.');
    result=await ownerTick({keyFile,publish:mode==='publish'});
    console.log(JSON.stringify(result));
  }catch(e){
    // Fixed error output: never print subprocess data, API bodies or secrets.
    result={state:'blocked',reason:'Release preflight or publication failed; inspect GitHub and local signer.'};
    console.error(result.reason);process.exitCode=1;
  }
  if(mode==='publish'&&path.isAbsolute(status||'')) await statusFile(status,result);
}
