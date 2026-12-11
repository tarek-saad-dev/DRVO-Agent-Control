// Fixed-repository, read-only metadata. Credentials and raw API responses never leave this module.
const BASE = 'https://api.github.com/repos/tarek-saad-dev/DRVO-Agent-Control';
const SHA = /^[a-f0-9]{40}$/;
const TAG = /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const STATES = new Set(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']);
const RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'neutral', 'stale', 'startup_failure']);
const MAX_BYTES = 128 * 1024;

async function json(response) {
  if (!response.ok || !response.body) throw new Error('github-unavailable');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('github-response-too-large');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createDevelopmentStatus({ token, now = Date.now, fetchImpl = fetch } = {}) {
  let cached = null;
  let retryAt = 0;
  let inFlight;
  const get = async (path) => json(await fetchImpl(BASE + path, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'DRVO-Workspace' },
  }));
  return async () => {
    if (!token) return { status: 'unconfigured' };
    if (now() < retryAt) return cached ? { ...cached, status: cached.status } : { status: 'unavailable' };
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const [ref, build, release] = await Promise.all([
          get('/git/ref/heads/main'), get('/actions/workflows/clean-build.yml/runs?branch=main&per_page=1'),
          get('/releases/latest'),
        ]);
        if (typeof ref?.object?.sha !== 'string' || !SHA.test(ref.object.sha) ||
            !Array.isArray(build?.workflow_runs) || !Array.isArray(release?.assets) ||
            typeof release.tag_name !== 'string' || !TAG.test(release.tag_name) ||
            release.draft !== false || release.prerelease !== false) throw new Error('github-invalid-metadata');
        const run = build.workflow_runs[0];
        const latestBuild = run && Number.isSafeInteger(run.id) && run.id > 0 &&
          typeof run.head_sha === 'string' && SHA.test(run.head_sha) && STATES.has(run.status) ?
          { id: run.id, commit: run.head_sha, status: run.status, conclusion: RESULTS.has(run.conclusion) ? run.conclusion : null } : null;
        cached = { status: 'fresh', checkedAt: now(), main: ref.object.sha, build: latestBuild,
          release: { tag: release.tag_name, hasCatalog: release.assets.some((a) => a?.name === 'drvo-update.signed.json') } };
        retryAt = now() + 300_000;
        return cached;
      } catch {
        if (cached) cached = { ...cached, status: 'stale' };
        retryAt = now() + 60_000;
        return cached ?? { status: 'unavailable' };
      }
    })().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}
