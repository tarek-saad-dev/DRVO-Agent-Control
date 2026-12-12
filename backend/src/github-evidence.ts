// Pure validation and exact GitHub evidence lookup. No secrets, writes or external URLs from callers.
export const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const FULL_SHA = /^[a-f0-9]{40}$/;
type ReadGitHub = (path: string) => Promise<any>;

export async function inspectCommit(repo: string, sha: string, registered: boolean, read: ReadGitHub) {
  if (!REPO_NAME.test(repo) || repo.split('/').some(x=>x==='.'||x==='..') || !FULL_SHA.test(sha)) throw new Error('exact-repo-and-commit-required');
  if (!registered) return { status:'unverified', reason:'repo-not-registered-for-project', repo, sha };
  let data: any;
  try { data=await read('/repos/'+repo+'/commits/'+sha); }
  catch { return {status:'unverified',reason:'github-unavailable-or-private',repo,sha}; }
  if (data?.sha!==sha) return {status:'unverified',reason:'github-commit-identity-mismatch',repo,sha};
  // Exact commit run listing, bounded and read-only. No aggregate PASS verdict.
  let ci: { status: string; runs: {id:number;name:string;status:string;conclusion:string|null}[]; total: number|null }={status:'unavailable',runs:[],total:null};
  try {
    const listing=await read('/repos/'+repo+'/actions/runs?head_sha='+sha+'&per_page=5');
    if (Array.isArray(listing?.workflow_runs) && Number.isSafeInteger(listing.total_count) && listing.total_count>=listing.workflow_runs.length && listing.workflow_runs.length<=5 &&
      listing.workflow_runs.every((r:any)=>r.head_sha===sha && String(r.repository?.full_name||'').toLowerCase()===repo.toLowerCase() && Number.isSafeInteger(r.id) && r.id>0 && typeof r.name==='string' && typeof r.status==='string' && (r.conclusion===null||typeof r.conclusion==='string'))) {
      ci={status:listing.workflow_runs.length?'runs-observed':listing.total_count===0?'no-runs':'unavailable',total:listing.total_count,
        runs:listing.workflow_runs.map((r:any)=>({id:r.id,name:r.name.slice(0,100),status:r.status.slice(0,40),conclusion:r.conclusion===null?null:r.conclusion.slice(0,40)}))};
    }
  } catch { /* commit existence remains valid even if Actions is inaccessible */ }
  // Commit existence and observed run results do not establish deployment or acceptance.
  return {status:'commit-exists',repo,sha,checkedAt:new Date().toISOString(),source:'github-api',
    url:'https://github.com/'+repo+'/commit/'+sha,ci};
}
