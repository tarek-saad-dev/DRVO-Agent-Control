// Read-only release handoff. Never posts an approval, signs or publishes.
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { REPO, COMMIT, github } from './update-release.mjs';
import { publishUnified, selectRun } from './publish-unified-release.mjs';
import { findApproval } from './owner-release-publisher.mjs';

const api = async (request, suffix) => JSON.parse(await request(['api','repos/'+REPO+suffix]));
export async function readiness(commit, {request=github, publisher=publishUnified, approval=findApproval}={}) {
  if (!COMMIT.test(commit ?? '')) throw Error('Invalid candidate commit.');
  // Match the pinned owner's selection of the latest main artifact push.
  const builds=(await api(request,'/actions/workflows/build-runtime-artifacts.yml/runs?branch=main&event=push&per_page=1')).workflow_runs;
  const build=builds?.[0];
  if (!build || build.head_sha!==commit) return {state:'not-current-release-build'};
  const checks=(await api(request,'/actions/workflows/clean-build.yml/runs?head_sha='+commit+'&event=push&per_page=10')).workflow_runs;
  let buildId, checkId;
  try { buildId=selectRun(builds,commit); checkId=selectRun(checks,commit); }
  catch { return {state:'awaiting-successful-main-checks'}; }
  const candidate=await publisher({approvedCommit:commit,publish:false,request});
  if(candidate.state==='already-published') return {...candidate,checkId};
  if(candidate.state!=='ready-to-sign'||candidate.commit!==commit||candidate.buildId!==buildId) throw Error('Release candidate changed.');
  const result=await approval(candidate,request);
  // Detect supersession before showing a receipt. The pinned signer checks again independently.
  const latest=(await api(request,'/actions/workflows/build-runtime-artifacts.yml/runs?branch=main&event=push&per_page=1')).workflow_runs?.[0];
  if(latest?.id!==buildId || latest.head_sha!==commit || latest.status!=='completed'||latest.conclusion!=='success') return {state:'not-current-release-build'};
  return {...candidate,checkId,pr:result.pr,receipt:result.body,state:result.receipt?'awaiting-signer':'awaiting-owner-approval'};
}
export function summary(result) {
  const base='https://github.com/'+REPO;
  const lines=['## Release readiness','', 'Status: **'+result.state+'**',''];
  if(result.version)lines.push('Version: v'+result.version, '');
  if(result.commit)lines.push('Commit: `'+result.commit+'`','');
  if(result.checkId)lines.push('[Exact main checks]('+base+'/actions/runs/'+result.checkId+')');
  if(result.buildId)lines.push('[Exact runtime artifacts]('+base+'/actions/runs/'+result.buildId+')');
  if(result.pr)lines.push('[Release PR — review and approve here]('+base+'/pull/'+result.pr+')');
  if(result.state==='awaiting-owner-approval')lines.push('', 'Both main runs passed. Review the release, then the repository owner may paste the following exact line as a new, unedited PR comment. This workflow is not an approval.', '', '```',result.receipt,'```');
  if(result.state==='awaiting-signer')lines.push('', 'Owner receipt detected. The independently pinned Windows signer must still validate and publish the release.');
  if(result.state==='already-published')lines.push('', 'Existing release verified by preflight; installation remains separate.');
  lines.push('', '[Published releases]('+base+'/releases)', '');
  return lines.join('\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  try {
    const result=await readiness(process.env.DRVO_CANDIDATE_SHA);
    const body=summary(result);
    if(process.env.GITHUB_STEP_SUMMARY)await appendFile(process.env.GITHUB_STEP_SUMMARY,body);
    console.log(result.state);
  } catch {
    console.error('Read-only release preflight failed; inspect the exact main checks and artifacts.');
    process.exitCode=1;
  }
}
