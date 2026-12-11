import { execFile } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ids = ['extension', 'windows-backend', 'windows-bridge', 'workspace'];
const unattended = ['windows-bridge', 'workspace'];

export function localUpdateCenter(dataDir: string, port: number) {
  const cache = process.env.DRVO_UPDATE_CACHE || path.join(dataDir, 'updates');
  const root = process.env.DRVO_SOURCE_ROOT || path.resolve(__dirname, '..', '..');
  const script = process.env.DRVO_UPDATER_ENTRY || path.join(root, 'tools', 'update-center.mjs');
  const policyFile = path.join(cache, 'automatic.json');
  let status: unknown = null;
  let checkedAt = 0;
  let running: Promise<unknown> | null = null;

  async function invoke(args: string[]) {
    if (running) throw Object.assign(new Error('update-busy'), { status: 409 });
    running = run(process.execPath, [script, ...args], {
      cwd: root, windowsHide: true, timeout: 480_000, maxBuffer: 24 * 1024,
      env: { ...process.env, DRVO_DATA_DIR: dataDir, DRVO_LOCAL_PORT: String(port), DRVO_UPDATE_HOST: 'windows', DRVO_SOURCE_ROOT: root },
    }).then(({ stdout }) => JSON.parse(stdout)).catch((error) => {
      const reason = typeof error.stderr === 'string' ? error.stderr.trim().split('\n').at(-1) : '';
      throw Object.assign(new Error(reason && !reason.includes('\\') && !reason.includes('/') ? reason : 'update-failed'), { status: 502 });
    }).finally(() => { running = null; });
    return running;
  }

  const settings = async () => {
    try { return JSON.parse(await readFile(policyFile, 'utf8')).components ?? []; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };

  async function check(force = false) {
    if (!force && status && Date.now() - checkedAt < 15 * 60_000) return status;
    const summary = await invoke(['check']);
    checkedAt = Date.now();
    status = { ...(summary as object), checkedAt, automatic: await settings() };
    return status;
  }

  const automatic = async () => {
    try {
      await check();
      await access(policyFile);
      if (!(await settings()).length) return;
      await invoke(['automatic']);
      checkedAt = 0;
    } catch { /* The operator can inspect errors in Update Center; do not disturb the backend. */ }
  };
  setInterval(() => void automatic(), 15 * 60_000).unref();

  return {
    check,
    async apply(body: { command?: unknown; component?: unknown; chromeIdle?: unknown }) {
      const { command, component } = body;
      if (command !== 'install' && command !== 'rollback' || typeof component !== 'string' ||
          !ids.includes(component) && !(command === 'install' && component === 'all')) {
        throw Object.assign(new Error('invalid-update-action'), { status: 400 });
      }
      const result = await invoke([command, component, ...(body.chromeIdle === true ? ['--chrome-idle'] : [])]);
      checkedAt = 0;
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
