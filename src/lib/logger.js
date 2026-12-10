// Activity Logger — bounded local log of controller events (never page content).
// The Phase 01 `log` key stays a small rolling list (shown in the side panel; readable by v0.1.0 on
// rollback). Every entry is ALSO forwarded to the sink (the Phase 02 history store with retention).
import { LIMITS } from './policy.js';
import { get, set, serialize } from './store.js';

let sink = null;
const extraSinks = [];
/** Additional forwarders (e.g. local database sync). Errors never affect logging. */
export function addLogSink(fn) { if (typeof fn === 'function') extraSinks.push(fn); }
/** Register a forwarder (e.g. History.append). Errors in the sink never affect logging. */
export function setLogSink(fn) { sink = typeof fn === 'function' ? fn : null; }

export function log(event, msg, { agentId = null, level = 'info', data, taskId = null, projectId = null, audit = false } = {}) {
  const entry = { t: Date.now(), level, event, agentId, msg };
  if (taskId) entry.taskId = taskId;
  if (data !== undefined) entry.data = data;
  if (sink) Promise.resolve().then(() => sink(entry, { taskId, projectId, audit })).catch(() => {});
  for (const f of extraSinks) Promise.resolve().then(() => f(entry, { taskId, projectId, audit })).catch(() => {});
  return serialize(async () => {
    const entries = await get('log', []);
    entries.push(entry);
    if (entries.length > LIMITS.logMaxEntries) entries.splice(0, entries.length - LIMITS.logMaxEntries);
    await set('log', entries);
  });
}

export function clearLog() {
  return serialize(() => set('log', []));
}
