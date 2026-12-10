// Local Persistence — chrome.storage.local wrapper.
// The service worker is the only writer; writes are serialized through a queue.
import { DEFAULT_SETTINGS } from './policy.js';

let queue = Promise.resolve();
/** Run fn exclusively (read-modify-write safety). */
export function serialize(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

export async function get(key, fallback) {
  const r = await chrome.storage.local.get(key);
  return r[key] === undefined ? fallback : r[key];
}

export async function set(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

export async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(await get('settings', {})) };
}

export function patchSettings(patch) {
  return serialize(async () => {
    const next = { ...(await getSettings()), ...patch };
    await set('settings', next);
    return next;
  });
}

/** Random id that identifies this Chrome profile's installation of the extension. */
export async function getProfileInstanceId() {
  return serialize(async () => {
    let id = await get('profileInstanceId', null);
    if (!id) { id = crypto.randomUUID(); await set('profileInstanceId', id); }
    return id;
  });
}

// In-flight markers survive a service-worker restart so an interrupted
// submission is surfaced as "unknown outcome" instead of being forgotten.
export function setInflight(agentId, value) {
  return serialize(async () => {
    const all = await get('inflight', {});
    if (value) all[agentId] = value; else delete all[agentId];
    await set('inflight', all);
  });
}
