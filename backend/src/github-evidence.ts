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
  // A commit's existence proves neither its contents meet acceptance criteria nor CI/deployment success.
  return {status:'commit-exists',repo,sha,checkedAt:new Date().toISOString(),source:'github-api',
    url:'https://github.com/'+repo+'/commit/'+sha};
}
