import { isPlanRef, isTaskRef } from './task-actions.mjs';

export const CATALOG_VIEWS = Object.freeze({
  projects: { path: '/projects', collection: 'projects', title: 'name', label: 'المشاريع' },
  agents: { path: '/team', collection: 'agents', title: 'name', label: 'الوكلاء' },
  tasks: { path: '/tasks', collection: 'tasks', title: 'title', label: 'المهام' },
  conversations: { path: '/conversations', collection: 'conversations', title: 'agentName', label: 'المحادثات', paged: true },
  memory: { path: '/knowledge', collection: 'records', title: 'title', status: 'certainty', label: 'الذاكرة' },
  approvals: { path: '/execution', collection: 'send', title: 'title', fixedStatus: 'awaiting-approval', label: 'الموافقات', group: 'todo' },
  plans: { path: '/execution', collection: 'plans', title: 'title', label: 'الخطط', group: 'todo' },
});
export const PAGE_SIZE = 3;
const TTL_MS = 45_000;
const pageValid = (page) => Number.isInteger(page) && page >= 0 && page <= 166;
const viewValid = (view) => Object.hasOwn(CATALOG_VIEWS, view);
const exact = (value, keys) => !!value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
const statusPattern = /^[a-zA-Z0-9_-]{1,24}$/;
const requestId = /^[a-f0-9-]{36}$/;

export function catalogSelection(url) {
  const view = url.searchParams.get('view');
  const page = url.searchParams.get('page') ?? '0';
  return viewValid(view) && /^\d{1,3}$/.test(page) && pageValid(Number(page))
    ? { view, page: Number(page) } : null;
}

export function isCatalogRequest(value) {
  return exact(value, ['id', 'view', 'page']) && typeof value.id === 'string' && requestId.test(value.id) &&
    typeof value.view === 'string' && viewValid(value.view) && pageValid(value.page);
}

export function catalogPath(request) {
  const spec = CATALOG_VIEWS[request.view];
  return spec.paged ? spec.path + '?limit=' + (PAGE_SIZE + 1) + '&offset=' + request.page * PAGE_SIZE : spec.path;
}

export function catalogPage(data, request, includeTaskRefs = false) {
  const spec = CATALOG_VIEWS[request.view];
  const source = spec.group ? data?.[spec.group] : data;
  const records = source?.[spec.collection];
  if (!Array.isArray(records)) throw new Error('invalid-local-catalog');
  const offset = spec.paged ? 0 : request.page * PAGE_SIZE;
  const rows = records.slice(offset, offset + PAGE_SIZE).map((record) => {
    const status = spec.fixedStatus ?? record?.[spec.status || 'status'];
    return {
      label: [...String(record?.[spec.title] ?? '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')].slice(0, 42).join(''),
      status: typeof status === 'string' && statusPattern.test(status) ? status : 'unknown',
      ...(includeTaskRefs && request.view === 'tasks' && isTaskRef(record?.taskId) ? { taskId: record.taskId } : {}),
      ...(includeTaskRefs && request.view === 'plans' && isPlanRef(record?.planId) ? { planId: record.planId } : {}),
    };
  });
  return { id: request.id, rows, more: request.page < 166 && records.length > offset + PAGE_SIZE };
}

function isCatalogReply(value) {
  return exact(value, ['id', 'rows', 'more']) && typeof value.id === 'string' && requestId.test(value.id) &&
    typeof value.more === 'boolean' && Array.isArray(value.rows) && value.rows.length <= PAGE_SIZE &&
    value.rows.every((row) => (exact(row, ['label', 'status']) ||
      exact(row, ['label', 'status', 'taskId']) && isTaskRef(row.taskId) ||
      exact(row, ['label', 'status', 'planId']) && isPlanRef(row.planId)) &&
      typeof row.label === 'string' && [...row.label].length <= 42 &&
      typeof row.status === 'string' && statusPattern.test(row.status));
}

// Keep only a small live working set per authenticated device. Never write catalog rows to disk.
export function createCatalogBroker(now, randomId) {
  const entries = new Map();
  function remove(key) {
    clearTimeout(entries.get(key)?.timer);
    entries.delete(key);
  }
  function expire(key, entry) {
    clearTimeout(entry.timer);
    entry.expires = now() + TTL_MS;
    entry.timer = setTimeout(() => remove(key), TTL_MS).unref();
  }
  function purge() {
    for (const [key, entry] of entries) if (entry.expires <= now()) remove(key);
  }
  return {
    read(selection) {
      purge();
      const key = selection.view + ':' + selection.page;
      if (!entries.has(key)) {
        if (entries.size >= 8) remove(entries.keys().next().value);
        const entry = { request: { id: randomId(), ...selection }, reply: null };
        entries.set(key, entry);
        expire(key, entry);
      }
      return entries.get(key).reply;
    },
    next() {
      purge();
      return [...entries.values()].find((entry) => !entry.reply)?.request;
    },
    reply(value) {
      purge();
      if (!isCatalogReply(value)) return false;
      const match = [...entries].find(([, entry]) => entry.request.id === value.id && !entry.reply);
      if (!match) return false;
      const [key, entry] = match;
      if (entry.request.view !== 'tasks' && value.rows.some((row) => row.taskId)) return false;
      if (entry.request.view !== 'plans' && value.rows.some((row) => row.planId)) return false;
      entry.reply = value;
      expire(key, entry);
      return true;
    },
    clear() { for (const key of entries.keys()) remove(key); },
  };
}
