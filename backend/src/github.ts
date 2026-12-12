// GitHub integration, READ-ONLY: public repositories only, no token stored, no write calls, no webhooks.
// A commit SHA that exists in a synced repository of the task's project can confirm a task's GitHub evidence.
import { Pool, q, T, cut } from './db';
import { Bad } from './manage';
import { inspectCommit, REPO_NAME, FULL_SHA } from './github-evidence';

const API = 'https://api.github.com';
const NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

async function gh(path: string, timeout=15000): Promise<any> {
  const r = await fetch(`${API}${path}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DRVO-Agent-Control-readonly' }, signal: AbortSignal.timeout(timeout) });
  if (r.status === 404) throw new Bad('repo-not-found-or-private');
  if (r.status === 403 || r.status === 429) throw new Bad('github-rate-limited-try-later');
  if (!r.ok) throw new Bad(`github-error-${r.status}`);
  return r.json();
}

export async function addRepo(pool: Pool, b: any) {
  const full = String(b.fullName || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/$/, '');
  if (!NAME.test(full)) throw new Bad('repo-must-be-owner/name');
  const p = await q(pool, 'SELECT 1 AS x FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), b.projectId] });
  if (!p.length) throw new Bad('project-not-found');
  await q(pool, `IF NOT EXISTS (SELECT 1 FROM integ.Repositories WHERE ProjectId = @p AND FullName = @f) INSERT integ.Repositories (ProjectId, FullName) VALUES (@p, @f)`, { p: [T.str(100), b.projectId], f: [T.str(200), full] });
  return { ok: true, fullName: full };
}

export async function reposList(pool: Pool, projectId: string | null) {
  return q(pool, `SELECT r.RepoId AS repoId, r.ProjectId AS projectId, r.FullName AS fullName, r.DefaultBranch AS defaultBranch, r.LastSyncAt AS lastSyncAt, r.LastError AS lastError,
    (SELECT COUNT(*) FROM integ.Commits c WHERE c.RepoId = r.RepoId) AS commits, (SELECT COUNT(*) FROM integ.PullRequests x WHERE x.RepoId = r.RepoId) AS prs
    FROM integ.Repositories r WHERE (@p IS NULL OR r.ProjectId = @p) ORDER BY r.FullName`, { p: [T.str(100), projectId] });
}

export async function removeRepo(pool: Pool, b: any) {
  await q(pool, 'DELETE integ.Commits WHERE RepoId = @r; DELETE integ.PullRequests WHERE RepoId = @r; DELETE integ.Repositories WHERE RepoId = @r', { r: [T.big(), b.repoId] });
  return { ok: true };
}

/** Pull the latest commits and pull requests (GET only). A failure is recorded on the repository and never affects the rest of the program. */
export async function syncRepo(pool: Pool, b: any) {
  const r = await q(pool, 'SELECT FullName FROM integ.Repositories WHERE RepoId = @r', { r: [T.big(), b.repoId] });
  if (!r.length) throw new Bad('repo-not-found');
  const full = r[0].FullName as string;
  try {
    const meta = await gh(`/repos/${full}`);
    const commits: any[] = await gh(`/repos/${full}/commits?per_page=30`);
    const prs: any[] = await gh(`/repos/${full}/pulls?state=all&per_page=20`);
    for (const c of commits) {
      await q(pool, `IF NOT EXISTS (SELECT 1 FROM integ.Commits WHERE RepoId = @r AND Sha = @s) INSERT integ.Commits (RepoId, Sha, Message, Author, CommittedAt, Url) VALUES (@r, @s, @m, @a, @d, @u)`,
        { r: [T.big(), b.repoId], s: [T.str(64), c.sha], m: [T.str(1000), cut(c.commit?.message, 1000)], a: [T.str(200), cut(c.commit?.author?.name, 200)], d: [T.time(), c.commit?.author?.date ? new Date(c.commit.author.date) : null], u: [T.str(400), cut(c.html_url, 400)] });
    }
    for (const p of prs) {
      await q(pool, `MERGE integ.PullRequests AS t USING (SELECT @r AS RepoId, @n AS Number) s ON t.RepoId = s.RepoId AND t.Number = s.Number
        WHEN MATCHED THEN UPDATE SET Title = @t, State = @st, Merged = @mg, UpdatedAt = @d, Url = @u, Author = @a
        WHEN NOT MATCHED THEN INSERT (RepoId, Number, Title, State, Merged, Author, UpdatedAt, Url) VALUES (@r, @n, @t, @st, @mg, @a, @d, @u);`,
        { r: [T.big(), b.repoId], n: [T.int(), p.number], t: [T.str(500), cut(p.title, 500)], st: [T.str(20), p.state], mg: [T.bit(), p.merged_at ? 1 : 0], a: [T.str(200), cut(p.user?.login, 200)], d: [T.time(), p.updated_at ? new Date(p.updated_at) : null], u: [T.str(400), cut(p.html_url, 400)] });
    }
    await q(pool, 'UPDATE integ.Repositories SET LastSyncAt = SYSUTCDATETIME(), LastError = NULL, DefaultBranch = @b WHERE RepoId = @r', { r: [T.big(), b.repoId], b: [T.str(100), cut(meta.default_branch, 100)] });
    return { ok: true, commits: commits.length, prs: prs.length };
  } catch (e: any) {
    await q(pool, 'UPDATE integ.Repositories SET LastError = @e WHERE RepoId = @r', { r: [T.big(), b.repoId], e: [T.str(500), cut(String(e?.message || e), 500)] });
    throw e;
  }
}

export async function commitsList(pool: Pool, projectId: string | null) {
  return q(pool, `SELECT TOP 100 c.Sha AS sha, c.Message AS message, c.Author AS author, c.CommittedAt AS committedAt, c.Url AS url, r.FullName AS repo
    FROM integ.Commits c JOIN integ.Repositories r ON r.RepoId = c.RepoId WHERE (@p IS NULL OR r.ProjectId = @p) ORDER BY c.CommittedAt DESC`, { p: [T.str(100), projectId] });
}

/** A commit reference (full or >= 7 chars) found in a synced repository of the project => independently confirmed evidence. */
export async function confirmCommit(pool: Pool, projectId: string, ref: string) {
  const sha = String(ref).trim().toLowerCase().replace(/^.*\/commit\//, '');
  if (!/^[0-9a-f]{7,64}$/.test(sha)) return null;
  const r = await q(pool, `SELECT TOP 1 c.Message AS message, r.FullName AS repo FROM integ.Commits c JOIN integ.Repositories r ON r.RepoId = c.RepoId WHERE r.ProjectId = @p AND c.Sha LIKE @s`, { p: [T.str(100), projectId], s: [T.str(70), `${sha}%`] });
  return r.length ? `${r[0].repo}: ${String(r[0].message || '').split('\n')[0]}` : null;
}

/** Exact project-scoped commit existence check, read-only, no stored credentials. */
export async function verifyCommitEvidence(pool: Pool, projectId: string, repo: string, sha: string) {
  if (!projectId || projectId.length>100 || !REPO_NAME.test(repo) || !FULL_SHA.test(sha)) throw new Bad('exact-repo-and-commit-required');
  const matches=await q(pool,'SELECT FullName FROM integ.Repositories WHERE ProjectId=@p AND FullName=@r',{p:[T.str(100),projectId],r:[T.str(200),repo]});
  return inspectCommit(repo,sha,matches.some(x=>String(x.FullName).toLowerCase()===repo.toLowerCase()),path=>gh(path,7000));
}
