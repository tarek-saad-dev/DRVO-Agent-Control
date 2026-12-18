import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ids = ['extension', 'windows-backend', 'windows-bridge', 'workspace'];
const unattended = ['windows-backend', 'windows-bridge', 'workspace'];

// Keep one short shared cache for visible clients; the existing 15-minute
// automatic installation cadence is independent. Explicit refresh is bounded.
export function useCachedUpdateStatus(age: number, force: boolean) {
  return age >= 0 && age < (force ? 10_000 : 45_000);
}
export function localUpdateCenter(dataDir: string, port: number, hooks: { onBackendActivated?: () => void } = {}) {
  const cache = process.env.DRVO_UPDATE_CACHE || path.join(dataDir, 'updates');
  const root = process.env.DRVO_SOURCE_ROOT || path.resolve(__dirname, '..', '..');
  const script = process.env.DRVO_UPDATER_ENTRY || path.join(root, 'tools', 'update-center.mjs');
  const policyFile = path.join(cache, 'automatic.json');
  let status: unknown = null;
  let checkedAt = 0;
  // Serialize discovery and mutations; the updater still owns the cross-process lock.
  // Bound waiting requests so repeated UI clicks cannot create an unbounded backlog.
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  let checking: Promise<any> | null = null;
  let lastFailureAt = 0;
  const jobs = extensionUpdateJobs(async command => {
    const result = await invoke([command, 'extension', '--chrome-idle']);
    checkedAt = 0;
    return result;
  });

  async function invoke(args: string[]) {
    if (pending >= 4) throw Object.assign(new Error('update-queue-full'), { status: 409 });
    pending++;
    const result = tail.then(() => run(process.execPath, [script, ...args], {
      cwd: root, windowsHide: true, timeout: 480_000, maxBuffer: 24 * 1024,
      env: { ...process.env, DRVO_DATA_DIR: dataDir, DRVO_LOCAL_PORT: String(port), DRVO_UPDATE_HOST: 'windows', DRVO_SOURCE_ROOT: root },
    })).then(({ stdout }) => JSON.parse(stdout)).catch((error) => {
      const lines = typeof error.stderr === 'string' ? error.stderr.trim().split(/\r?\n/).filter(Boolean) : [];
      let reason = lines.length ? lines[lines.length - 1].trim() : '';
      if (reason.startsWith('Error: ')) reason = reason.slice(7);
      if (!reason || reason.includes('\\') || reason.includes('/')) reason = 'update-failed';
      throw Object.assign(new Error(reason.slice(0, 160)), { status: 502 });
    }).finally(() => { pending--; });
    // A rejected command must not prevent the next one from running.
    tail = result.then(() => {}, () => {});
    return result;
  }

  const settings = async () => {
    try { return JSON.parse(await readFile(policyFile, 'utf8')).components ?? []; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };

  async function check(force = false): Promise<any> {
    if (checking) return checking;
    if (status && checkedAt && useCachedUpdateStatus(Date.now() - checkedAt, force)) return status;
    if (lastFailureAt && Date.now() - lastFailureAt < (force ? 10_000 : 60_000)) throw Object.assign(new Error('update-check-unavailable'), { status: 503 });
    checking = (async () => {
      try {
        const summary = await invoke(['check']);
        const automatic = await settings();
        checkedAt = Date.now();
        status = { ...(summary as object), checkedAt, automatic };
        return status;
      } catch (error) {
        lastFailureAt = Date.now();
        throw error;
      }
    })().finally(() => { checking = null; });
    return checking;
  }

  const automatic = async () => {
    try {
      await check();
      await access(policyFile);
      if (!(await settings()).length) return;
      const result: any = await invoke(['automatic']);
      checkedAt = 0;
      if ((result?.updated || []).some((item: any) => item?.id === 'windows-backend')) hooks.onBackendActivated?.();
    } catch { /* The operator can inspect errors in Update Center; do not disturb the backend. */ }
  };
  setInterval(() => void automatic(), 15 * 60_000).unref();

  return {
    check,
    extensionJobStatus: jobs.status,
    startExtensionJob: jobs.start,
    async extensionNotice(force = false) {
      const state = await check(force);
      const item = state.components?.find((c: any) => c.id === 'extension');
      return { latest: state.latest ?? null, checkedAt: state.checkedAt, extension: item ? {
        installed: item.installed ?? null, available: item.available ?? null, update: item.update === true, rollback: item.rollback === true,
      } : null };
    },
    async apply(body: { command?: unknown; component?: unknown; chromeIdle?: unknown }) {
      const { command, component } = body;
      if (command !== 'install' && command !== 'rollback' || typeof component !== 'string' ||
          !ids.includes(component) && !(command === 'install' && component === 'all')) {
        throw Object.assign(new Error('invalid-update-action'), { status: 400 });
      }
      const result: any = await invoke([command, component, ...(body.chromeIdle === true ? ['--chrome-idle'] : [])]);
      checkedAt = 0;
      if ((result?.updated || []).some((item: any) => item?.id === 'windows-backend')) hooks.onBackendActivated?.();
      return result;
    },
    async setAutomatic(components: unknown) {
      if (!Array.isArray(components) || components.some((id) => !unattended.includes(id))) {
        throw Object.assign(new Error('invalid-automatic-update-selection'), { status: 400 });
      }
      await mkdir(cache, { recursive: true });
      const tmp = policyFile + '.tmp';
      await writeFile(tmp, JSON.stringify({ components: [...new Set(components)] }));
      await rename(tmp, policyFile);
      checkedAt = 0;
      return { ok: true };
    },
  };
}

// One bounded local job, no arbitrary component, path, command line or signing capability.
// The existing updater owns package verification, compatibility, locking and rollback.
export function extensionUpdateJobs(execute: (command: 'install' | 'rollback') => Promise<unknown>) {
  type Job = { id: string; command: 'install' | 'rollback'; state: 'running' | 'done' | 'failed'; error?: string };
  let job: Job | null = null;
  const status = () => job ? { ...job } : { state: 'idle' };
  function start(body: any) {
    if (!body || Object.keys(body).some(k => !['id','command','chromeIdle'].includes(k)) ||
        typeof body.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.id) ||
        !['install','rollback'].includes(body.command) || body.chromeIdle !== true) {
      throw Object.assign(new Error('invalid-extension-update'), { status: 400 });
    }
    if (job && job.id === body.id) {
      if (job.command !== body.command) throw Object.assign(new Error('update-job-mismatch'), { status: 409 });
      return status();
    }
    if (job?.state === 'running') throw Object.assign(new Error('update-busy'), { status: 409 });
    const current: Job = { id: body.id, command: body.command, state: 'running' };
    job = current;
    void Promise.resolve().then(() => execute(current.command)).then(() => { current.state = 'done'; },
      () => { current.state = 'failed'; current.error = 'Update failed; check the local Update Center. No automatic retry.'; });
    return status();
  }
  return { start, status };
}
