import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { EXTENSION_ID } from './config';

const run = promisify(execFile);
const ids = ['extension', 'windows-backend', 'windows-bridge', 'workspace'];
const unattended = ['windows-backend', 'windows-bridge', 'workspace'];

export async function verifiedExtensionInstallation(root: string, extensionId = EXTENSION_ID) {
  try {
    const installed = path.join(path.resolve(root), 'installed');
    const prefix = (installed.endsWith(path.sep) ? installed : installed + path.sep).toLowerCase();
    const record = JSON.parse(await readFile(path.join(installed, 'deploy.json'), 'utf8'));
    if (record?.format !== 'drvo-deploy/1' || record?.extensionId !== extensionId ||
        typeof record.version !== 'string' || !record.files || typeof record.files !== 'object' || Array.isArray(record.files)) return null;
    const manifest = JSON.parse(await readFile(path.join(installed, 'manifest.json'), 'utf8'));
    if (manifest?.version !== record.version) return null;
    const files = Object.entries(record.files);
    if (!files.length || !Object.hasOwn(record.files, 'manifest.json')) return null;
    for (const [name, digest] of files) {
      if (typeof name !== 'string' || !name || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return null;
      const file = path.resolve(installed, name);
      if (!file.toLowerCase().startsWith(prefix)) return null;
      const body = await readFile(file);
      if (createHash('sha256').update(body).digest('hex') !== digest) return null;
    }
    return {
      version: record.version,
      deployedAt: typeof record.deployedAt === 'string' ? record.deployedAt : null,
      previousVersion: typeof record.previousVersion === 'string' ? record.previousVersion : null,
    };
  } catch { return null; }
}

async function chromeProfileInstallations(chromeUserData: string, extensionId: string) {
  const found = new Map<string, { root: string; at: number }>();
  const profiles = await readdir(chromeUserData, { withFileTypes: true }).catch(() => []);
  for (const profile of profiles) {
    if (!profile.isDirectory()) continue;
    for (const name of ['Secure Preferences', 'Preferences']) {
      const raw = await readFile(path.join(chromeUserData, profile.name, name), 'utf8').catch(() => '');
      if (!raw.includes(extensionId)) continue;
      let pref: any;
      try { pref = JSON.parse(raw); } catch { continue; }
      const loaded = pref?.extensions?.settings?.[extensionId]?.path;
      if (typeof loaded !== 'string' || !path.isAbsolute(loaded)) continue;
      const resolved = path.resolve(loaded);
      const root = path.basename(resolved).toLowerCase() === 'installed' ? path.dirname(resolved) : resolved;
      if (path.resolve(root, 'installed').toLowerCase() !== resolved.toLowerCase()) continue;
      const record = await verifiedExtensionInstallation(root, extensionId);
      if (!record) continue;
      const key = root.toLowerCase();
      const at = Date.parse(record.deployedAt || '') || 0;
      const existing = found.get(key);
      if (!existing || at > existing.at) found.set(key, { root, at });
    }
  }
  return [...found.values()].sort((a, b) => b.at - a.at).map(({ root }) => root);
}

// The backend source checkout and the folder Chrome loaded as an unpacked
// extension may be different checkouts. Prefer an explicit deployment root,
// then the verified extension folder recorded in Chrome's own profile, and
// only fall back to the backend source root for co-located installations.
export async function resolveExtensionRoot({ sourceRoot, env = process.env, extensionId = EXTENSION_ID,
  chromeUserData }: { sourceRoot: string; env?: NodeJS.ProcessEnv; extensionId?: string; chromeUserData?: string; }) {
  const source = path.resolve(sourceRoot);
  const explicit = env.DRVO_EXTENSION_ROOT?.trim();
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw Object.assign(new Error('Extension installation root must be an absolute path.'), { status: 500 });
    const resolved = path.resolve(explicit);
    return path.basename(resolved).toLowerCase() === 'installed' ? path.dirname(resolved) : resolved;
  }
  const userData = chromeUserData || env.DRVO_CHROME_USER_DATA ||
    (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data') : null);
  if (userData && path.isAbsolute(userData)) {
    const discovered = await chromeProfileInstallations(userData, extensionId);
    if (discovered.length) return discovered[0];
  }
  return source;
}

// Keep one short shared cache for visible clients; the existing 15-minute
// automatic installation cadence is independent. Explicit refresh is bounded.
export function useCachedUpdateStatus(age: number, force: boolean) {
  return age >= 0 && age < (force ? 10_000 : 45_000);
}
export function localUpdateCenter(dataDir: string, port: number, hooks: { onBackendActivated?: () => void; extensionRoot?: string } = {}) {
  const cache = process.env.DRVO_UPDATE_CACHE || path.join(dataDir, 'updates');
  const root = process.env.DRVO_SOURCE_ROOT || path.resolve(__dirname, '..', '..');
  const script = process.env.DRVO_UPDATER_ENTRY || path.join(root, 'tools', 'update-center.mjs');
  const policyFile = path.join(cache, 'automatic.json');
  let status: unknown = null;
  let checkedAt = 0;
  let running: Promise<unknown> | null = null;
  let checking: Promise<any> | null = null;
  let lastFailureAt = 0;
  const jobs = extensionUpdateJobs(async command => {
    if (checking) await checking;
    const result = await invoke([command, 'extension', '--chrome-idle']);
    checkedAt = 0;
    return result;
  });

  async function invoke(args: string[]) {
    if (running) throw Object.assign(new Error('update-busy'), { status: 409 });
    const execute = async () => {
      const extensionRoot = hooks.extensionRoot
        ? await resolveExtensionRoot({ sourceRoot: root, env: { ...process.env, DRVO_EXTENSION_ROOT: hooks.extensionRoot } })
        : await resolveExtensionRoot({ sourceRoot: root });
      const { stdout } = await run(process.execPath, [script, ...args], {
        cwd: root, windowsHide: true, timeout: 480_000, maxBuffer: 24 * 1024,
        env: { ...process.env, DRVO_DATA_DIR: dataDir, DRVO_LOCAL_PORT: String(port), DRVO_UPDATE_HOST: 'windows',
          DRVO_SOURCE_ROOT: root, DRVO_EXTENSION_ROOT: extensionRoot },
      });
      return JSON.parse(stdout);
    };
    running = execute().catch((error) => {
      const lines = typeof error.stderr === 'string' ? error.stderr.trim().split(/\r?\n/).filter(Boolean) : [];
      let reason = lines.length ? lines[lines.length - 1].trim() : '';
      if (reason.startsWith('Error: ')) reason = reason.slice(7);
      if (!reason || reason.includes('\\') || reason.includes('/')) reason = 'update-failed';
      throw Object.assign(new Error(reason.slice(0, 160)), { status: 502 });
    }).finally(() => { running = null; });
    return running;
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
