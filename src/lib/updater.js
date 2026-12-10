// Self-update for the stable installation folder (`installed\`), using only supported mechanisms.
//
// The deploy tool (tools/deploy.mjs) writes a verified release into the folder Chrome loaded once,
// then `deploy.json` (version + SHA-256 of every file) and `manifest.json` LAST. Chrome serves an
// unpacked extension's files from disk, but only re-reads the manifest on reload. So:
//   running version  = chrome.runtime.getManifest().version   (what Chrome has loaded)
//   deployed version = manifest.json fetched from disk          (what the deploy tool installed)
// When they differ, DRVO verifies every file against deploy.json and — only when idle (no send in
// progress, no dispatch, no step being sent) — calls chrome.runtime.reload(). Chrome then reloads the
// extension in place: same id, same storage. Requires Chrome's Developer mode (as for any unpacked
// extension). A partial or tampered deployment is never applied.

export const DEPLOY_FILE = 'deploy.json';

async function sha256Hex(buf) {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param deps.running      running version (chrome.runtime.getManifest().version)
 * @param deps.extensionId  chrome.runtime.id
 * @param deps.read(path)   → Promise<ArrayBuffer|null> reading an extension file from disk
 * @param deps.isIdle()     → Promise<boolean>
 */
export async function inspectDeployment({ running, extensionId, read }) {
  const text = async (p) => { const b = await read(p); return b ? new TextDecoder().decode(b) : null; };
  let disk;
  try { disk = JSON.parse(await text('manifest.json')); } catch { return { state: 'error', reason: 'manifest unreadable', running }; }
  if (disk.version === running) return { state: 'current', running, deployed: disk.version };
  let dep;
  try { dep = JSON.parse(await text(DEPLOY_FILE)); } catch { dep = null; }
  if (!dep) return { state: 'incomplete', reason: 'no deployment record (deploy.json)', running, deployed: disk.version };
  if (dep.version !== disk.version) return { state: 'incomplete', reason: 'deployment record does not match manifest (deployment in progress?)', running, deployed: disk.version };
  if (dep.extensionId && dep.extensionId !== extensionId) return { state: 'refused', reason: 'deployment is for a different extension id', running, deployed: disk.version };
  const files = Object.entries(dep.files || {});
  if (!files.length || !dep.files['manifest.json']) return { state: 'incomplete', reason: 'deployment record lists no files', running, deployed: disk.version };
  for (const [file, want] of files) {
    const buf = await read(file);
    if (!buf) return { state: 'incomplete', reason: `missing file ${file}`, running, deployed: disk.version };
    if ((await sha256Hex(buf)) !== want) return { state: 'incomplete', reason: `checksum mismatch ${file}`, running, deployed: disk.version };
  }
  return { state: 'ready', running, deployed: disk.version, files: files.length, previousVersion: dep.previousVersion || null, deployedAt: dep.deployedAt || null };
}

/** Decide and (if safe) apply. Returns the inspection result with the action taken. */
export async function checkAndApply(deps) {
  const r = await inspectDeployment(deps);
  if (r.state !== 'ready') return r;
  if (!(await deps.isIdle())) return { ...r, state: 'deferred', reason: 'waiting until no send or dispatch is in progress' };
  await deps.beforeReload?.(r);
  deps.reload();
  return { ...r, state: 'applying' };
}

/** Chrome implementations of the deps. */
export const chromeDeps = () => ({
  running: chrome.runtime.getManifest().version,
  extensionId: chrome.runtime.id,
  read: async (p) => {
    try {
      const res = await fetch(chrome.runtime.getURL(p), { cache: 'no-store' });
      return res.ok ? await res.arrayBuffer() : null;
    } catch { return null; }
  },
  reload: () => chrome.runtime.reload(),
});
