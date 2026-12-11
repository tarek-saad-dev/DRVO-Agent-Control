import { readFileSync } from 'node:fs';
import path from 'node:path';
import { writeFile, rename } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { catalogPage, catalogPath, isCatalogRequest } from '../../central/catalog.mjs';
import { isTaskAction } from '../../central/task-actions.mjs';
import { isHeartbeat, isOverview, isComponentReport } from '../../central/protocol.mjs';

export async function sendHeartbeat({ controlUrl, token, localPort = 47321, overviewToken, shareCatalog = false, allowTaskActions = false, reportComponents = readRuntimeInventory, fetchImpl = fetch }) {
  const target = new URL(controlUrl);
  if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' ||
      target.search || target.hash || typeof token !== 'string' || token.length < 48) {
    throw new Error('Configure a bare HTTPS control-plane URL and a scoped device token.');
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Invalid local API port.');
  let heartbeat = { protocol: 1, backend: null, schema: null, database: 'unavailable' };
  let supportsTaskActions = false;
  let localHealth = null;
  try {
    const response = await fetchImpl('http://127.0.0.1:' + localPort + '/health', {
      signal: AbortSignal.timeout(3000), redirect: 'error',
    });
    if (response.ok) {
      localHealth = await response.json();
      const { ok, version: backend, schemaVersion: schema, taskOperations } = localHealth;
      const candidate = { protocol: 1, backend, schema, database: 'ready' };
      if (ok === true && isHeartbeat(candidate)) {
        heartbeat = candidate;
        supportsTaskActions = taskOperations === 1;
      }
    }
  } catch { /* The node is reachable but its local database health is unavailable. */ }
  if (overviewToken && heartbeat.database === 'ready') {
    try {
      const response = await fetchImpl('http://127.0.0.1:' + localPort + '/overview', {
        signal: AbortSignal.timeout(3000), redirect: 'error', headers: { 'X-DRVO-Token': overviewToken },
      });
      if (response.ok) {
        const { counts } = await response.json();
        const overview = { projects: counts?.projects, agents: counts?.agents, tasks: counts?.tasks };
        if (isOverview(overview)) heartbeat.overview = overview;
      }
    } catch { /* The optional counts are not available. */ }
  }
  if (shareCatalog && overviewToken) {
    heartbeat.catalogEnabled = true;
    if (allowTaskActions && supportsTaskActions) heartbeat.taskActionsEnabled = true;
  }
  const deliver = (payload) => fetchImpl(new URL('/v1/heartbeat', target).href, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
  });
  const sent = await deliver(heartbeat);
  if (!sent.ok) throw new Error('Control plane refused heartbeat (' + sent.status + ').');
  if (!heartbeat.catalogEnabled) return;
  const { catalogRequest, taskAction, componentReportRequested } = await sent.json();
  if (componentReportRequested === true && typeof reportComponents === 'function' && !catalogRequest && !taskAction) {
    try {
      const componentReport = await reportComponents(localHealth);
      if (isComponentReport(componentReport)) await deliver({ componentReport });
    } catch { /* Optional version telemetry cannot disrupt heartbeat or task handling. */ }
    return;
  }
  if (heartbeat.database !== 'ready') return;
  if (heartbeat.taskActionsEnabled && isTaskAction(taskAction) && taskAction.expiresAt > Date.now()) {
    const local = 'http://127.0.0.1:' + localPort;
    const prepare = taskAction.operation === 'prepare-execution';
    const dependency = taskAction.operation === 'add-dependency';
    const plan = taskAction.operation === 'apply-plan';
    const path = plan ? '/manage/ai/plan/apply' : dependency ? '/manage/task/dependency'
      : prepare ? '/manage/task/execute' : '/manage/task/status';
    const details = dependency ? { dependsOn: taskAction.dependsOn }
      : prepare ? {} : { status: taskAction.operation, note: 'Changed from hosted Workspace' };
    let outcome = 'unknown';
    try {
      const result = await fetchImpl(local + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', origin: local, 'X-DRVO-Token': overviewToken },
        body: JSON.stringify(plan ? { planId: taskAction.planId } : {
          taskId: taskAction.taskId, expectedStatus: taskAction.expectedStatus, ...details,
        }),
      });
      if (result.ok) {
        const receipt = await result.json();
        if (prepare ? Number.isSafeInteger(receipt.requestId) : receipt.ok === true) outcome = 'applied';
      }
      else if (result.status >= 400 && result.status < 500) outcome = 'rejected';
    } catch { /* The mutation may have committed. Do not retry. */ }
    const receipt = await deliver({ taskActionReply: { id: taskAction.id, outcome } });
    if (!receipt.ok) throw new Error('Control plane rejected task outcome (' + receipt.status + ').');
    return;
  }
  if (!isCatalogRequest(catalogRequest)) return;
  const response = await fetchImpl('http://127.0.0.1:' + localPort + catalogPath(catalogRequest), {
    signal: AbortSignal.timeout(3000), redirect: 'error', headers: { 'X-DRVO-Token': overviewToken },
  });
  if (!response.ok) throw new Error('Local catalog read failed (' + response.status + ').');
  const payload = { catalogReply: catalogPage(await response.json(), catalogRequest, heartbeat.taskActionsEnabled) };
  if (Buffer.byteLength(JSON.stringify(payload)) > 1024) throw new Error('Catalog page exceeds transport limit.');
  const accepted = await deliver(payload);
  if (!accepted.ok) throw new Error('Control plane rejected the catalog response (' + accepted.status + ').');
}

// Selections are not proof of execution. Chrome is staged, Workspace is selected,
// and Backend is running only when the live health identifies the selected commit.
export function componentInventory(current, activeBridge, health) {
  const item = (record, state) => {
    if (!record || typeof record.version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(record.version)) return null;
    const release = typeof record.tag === 'string' && /^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(record.tag) ? record.tag : null;
    return { version: record.version, release, state };
  };
  const backend = current?.['windows-backend'];
  return {
    extension: item(current?.extension, 'staged'),
    'windows-backend': backend ? item(backend, health?.ok === true &&
      typeof backend.commit === 'string' && /^[a-f0-9]{40}$/.test(backend.commit) &&
      health.runtimeCommit === backend.commit && health.version === backend.version ? 'running' : 'restart-required')
      : health?.ok === true ? item({ version: health.version }, 'running') : null,
    'windows-bridge': item(activeBridge, 'running'),
    workspace: item(current?.workspace, 'selected'),
  };
}

export function componentInventoryFromCache(cache, health, moduleUrl = import.meta.url) {
  if (!cache) return null;
  let current;
  try { current = JSON.parse(readFileSync(path.join(cache, 'current.json'), 'utf8')).current; }
  catch { return null; }
  const active = current?.['windows-bridge'];
  const selectedPath = typeof active?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(active.sha256)
    ? pathToFileURL(path.join(cache, 'packages', 'windows-bridge', active.sha256, 'backend', 'bridge', 'heartbeat.mjs')).href : null;
  return componentInventory(current, selectedPath === moduleUrl ? active : null, health);
}

function readRuntimeInventory(health) {
  const data = process.env.DRVO_DATA_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'DRVO'));
  return componentInventoryFromCache(process.env.DRVO_UPDATE_CACHE || (data && path.join(data, 'updates')), health);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const overviewToken = process.env.DRVO_OVERVIEW_TOKEN_FILE
    ? JSON.parse(readFileSync(process.env.DRVO_OVERVIEW_TOKEN_FILE, 'utf8').replace(/^\uFEFF/, '')).ui : undefined;
  const data = process.env.DRVO_DATA_DIR || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'DRVO'));
  const cache = process.env.DRVO_UPDATE_CACHE || (data && path.join(data, 'updates'));
  let active;
  if (cache) {
    try { active = JSON.parse(readFileSync(path.join(cache, 'current.json'), 'utf8')).current?.['windows-bridge']; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let runner = sendHeartbeat;
  if (active) {
    if (!/^[0-9a-f]{64}$/.test(active.sha256)) throw new Error('Invalid bridge runtime selection.');
    const file = path.join(cache, 'packages', 'windows-bridge', active.sha256, 'backend', 'bridge', 'heartbeat.mjs');
    runner = (await import(pathToFileURL(file).href)).sendHeartbeat;
  }
  runner({
    controlUrl: process.env.DRVO_CONTROL_URL,
    token: process.env.DRVO_DEVICE_TOKEN,
    overviewToken,
    shareCatalog: process.env.DRVO_REMOTE_CATALOG === '1',
    allowTaskActions: process.env.DRVO_REMOTE_TASK_ACTIONS === '1',
    localPort: Number(process.env.DRVO_LOCAL_PORT ?? 47321),
  }).then(async () => {
    if (active) {
      const tmp = path.join(cache, 'bridge-health.tmp');
      await writeFile(tmp, JSON.stringify({ sha256: active.sha256 }));
      await rename(tmp, path.join(cache, 'bridge-health.json'));
    }
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
