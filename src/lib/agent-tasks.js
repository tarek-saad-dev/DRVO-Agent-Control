// Multi-task Agent Loop center: several independent Agent Loops at the same time.
// Each task owns one existing relay instance (supervisor, workers, queues, checkpoint,
// activity log and configuration). No second orchestration engine and no extra service.
import { classifyUrl } from './policy.js';

export const TASK_BUSINESSES = Object.freeze(['DRVO Tech', 'Cut Salon', 'Creative Marketing', 'Hawai', 'Personal']);
export const TASK_PRIORITIES = Object.freeze(['low', 'normal', 'high']);
export const TASK_LOG_LIMIT = 100;
export const DEFAULT_TASK_ID = 'default';
const CLI_TYPES = ['opencode', 'kilo', 'claude'];
const isCli = (type) => CLI_TYPES.includes(type);

const randomId = () => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'task-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
};

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const clone = (value) => structuredClone(value);

export function normalizeWorker(worker) {
  if (!worker || typeof worker !== 'object') return null;
  const type = isCli(worker.type) ? worker.type : ['freebuff', 'gemini'].includes(worker.type) ? worker.type : 'chatgpt';
  if (isCli(type)) {
    return {
      type,
      url: '',
      projectDir: String(worker.projectDir || '').trim(),
      model: typeof worker.model === 'string' ? worker.model.trim() : '',
      ...(typeof worker.sessionId === 'string' && worker.sessionId ? { sessionId: worker.sessionId } : {}),
      ...(typeof worker.workerId === 'string' && worker.workerId ? { workerId: worker.workerId } : {}),
    };
  }
  return { type, url: String(worker.url || '').trim() };
}

export function normalizeSupervisor(supervisor) {
  if (!supervisor || typeof supervisor !== 'object') return null;
  const worker = normalizeWorker(supervisor);
  return worker;
}

export function normalizeLinks(links = {}) {
  const workers = Array.isArray(links?.workers)
    ? links.workers.map(normalizeWorker).filter(Boolean)
    : Array.isArray(links?.workerUrls)
      ? links.workerUrls.map((url) => normalizeWorker({ type: classifyUrl(String(url || '')).targetId, url })).filter(Boolean)
      : [];
  let supervisorUrl = String(links?.supervisorUrl || '').trim();
  let supervisor = normalizeSupervisor(links?.supervisor);
  if (supervisor && isCli(supervisor.type)) {
    supervisorUrl = '';
  } else if (supervisor) {
    supervisorUrl = supervisor.url || supervisorUrl;
  } else if (supervisorUrl) {
    const targetId = classifyUrl(supervisorUrl).targetId;
    const type = ['freebuff', 'gemini'].includes(targetId) ? targetId : 'chatgpt';
    supervisor = { type, url: supervisorUrl };
  }
  return { supervisorUrl, supervisor, workers };
}

const conversationKey = (worker) => {
  if (isCli(worker?.type) || worker?.type === 'chatgpt' || worker?.type === 'freebuff' || worker?.type === 'gemini') {
    if (isCli(worker?.type)) return null;
    const c = classifyUrl(String(worker.url || ''));
    return c.ok ? `conversation:${c.canonicalUrl}` : null;
  }
  return null;
};
const projectKey = (worker) => {
  if (!isCli(worker?.type)) return null;
  const dir = String(worker.projectDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return dir ? `project:${dir}` : null;
};

/** Keys that must not be used by two active tasks at the same time. */
export function linkKeys(links) {
  const out = new Set();
  const { supervisor, workers } = normalizeLinks(links);
  if (supervisor) {
    const chat = isCli(supervisor.type) ? null : classifyUrl(supervisor.url);
    if (chat?.ok) out.add(`conversation:${chat.canonicalUrl}`);
    const p = projectKey(supervisor);
    if (p) out.add(p);
  }
  for (const w of workers) {
    const c = conversationKey(w);
    if (c) out.add(c);
    const p = projectKey(w);
    if (p) out.add(p);
  }
  return out;
}

const configuredWorkers = (workers) => (Array.isArray(workers) ? workers : []).filter((w) =>
  isCli(w?.type) ? !!String(w.projectDir || '').trim() : !!classifyUrl(String(w?.url || '')).ok);

function freshTask({ id, name, business, priority, notes, supervisorUrl, supervisor, workers }, now) {
  const links = normalizeLinks({ supervisorUrl, supervisor, workers });
  return {
    id: typeof id === 'string' && id ? id : randomId(),
    name: text(name, 120) || 'New Task',
    business: text(business, 80) || TASK_BUSINESSES[0],
    priority: TASK_PRIORITIES.includes(priority) ? priority : 'normal',
    notes: String(notes ?? '').slice(0, 20000),
    supervisorUrl: links.supervisorUrl,
    supervisor: links.supervisor,
    workers: links.workers.length ? links.workers : [{ type: 'chatgpt', url: '' }],
    archived: false,
    paused: false,
    startedAt: null,
    elapsedMs: 0,
    createdAt: now,
    updatedAt: now,
    log: [],
  };
}

/**
 * @param deps.store { load, save, loadRun(taskId), saveRun(taskId, run), removeRun(taskId), loadLegacy? }
 * @param deps.relayFactory({ taskId, load, save, log }) → relay instance from createRelay
 * @param deps.log(event, msg, data)
 */
export function createTaskManager({ store, relayFactory, log = async () => {}, now = Date.now }) {
  let tasks = {};
  let loaded = null;
  const relays = new Map();
  let saveTail = Promise.resolve();

  const saveTasks = () => {
    const copy = clone({ version: 1, tasks });
    const p = saveTail.then(() => store.save(copy));
    saveTail = p.catch(() => {});
    return p;
  };

  async function addLog(taskId, event, msg) {
    const task = tasks[taskId];
    if (!task) return;
    task.log = Array.isArray(task.log) ? task.log : [];
    task.log.push({ at: now(), event: String(event || '').slice(0, 80), msg: String(msg || '').slice(0, 300) });
    if (task.log.length > TASK_LOG_LIMIT) task.log = task.log.slice(-TASK_LOG_LIMIT);
    task.updatedAt = now();
    await saveTasks().catch(() => {});
  }

  function relayFor(taskId) {
    if (!tasks[taskId]) return null;
    let relay = relays.get(taskId);
    if (!relay) {
      relay = relayFactory({
        taskId,
        load: () => store.loadRun(taskId),
        save: (run) => store.saveRun(taskId, run),
        log: (event, msg) => addLog(taskId, event, msg),
      });
      relays.set(taskId, relay);
    }
    return relay;
  }

  const snapshotRaw = (taskId) => relays.get(taskId)?.snapshot() || null;

  function statusOf(task) {
    if (task.archived) return 'archived';
    const s = snapshotRaw(task.id);
    if (s?.status === 'running') {
      if (task.paused) return 'paused';
      const lanes = [s.supervisor, ...s.workers].filter(Boolean);
      if (lanes.some((p) => p.phase === 'blocked')) return 'needs-attention';
      return 'running';
    }
    if (s?.status === 'completed') return 'completed';
    if (task.paused) return 'paused';
    if (s?.status === 'stopped') {
      if (!s.reason || /^Stopped by you$/i.test(s.reason) || s.reason === 'live-disabled') return 'stopped';
      return 'needs-attention';
    }
    return 'idle';
  }

  function activityOf(task, s) {
    if (!s) return task.archived ? 'Archived' : 'Idle';
    if (s.status === 'running') {
      const lanes = [s.supervisor, ...s.workers].filter(Boolean);
      const blocked = lanes.find((p) => p.phase === 'blocked');
      if (blocked) return `Needs review: ${blocked.reason || 'blocked'}`;
      const active = lanes.find((p) => !['idle'].includes(p.phase));
      if (!active) return 'Idle';
      const cli = isCli(active.targetId) || isCli(active.type);
      const provider = active.targetId === 'claude' || active.type === 'claude' ? 'Claude' : active.targetId === 'kilo' || active.type === 'kilo' ? 'Kilo' : 'OpenCode';
      if (active.phase === 'waiting-send') return 'Queued to send';
      if (active.phase === 'sending') return 'Sending';
      if (active.phase === 'waiting-response') return cli ? `Running ${provider}` : 'Waiting for reply';
      if (active.phase === 'capturing') return 'Capturing reply';
      if (active.phase === 'storing') return 'Saving reply';
      return active.phase || 'Working';
    }
    if (task.paused) return 'Paused';
    if (s.status === 'completed') return 'Completed';
    if (s.status === 'stopped') return s.reason || 'Stopped';
    return 'Idle';
  }

  function summarize(task) {
    const s = snapshotRaw(task.id);
    const status = statusOf(task);
    const elapsedMs = (task.elapsedMs || 0) +
      (s?.status === 'running' && !task.paused && task.startedAt ? Math.max(0, now() - task.startedAt) : 0);
    return {
      id: task.id,
      name: task.name,
      business: task.business,
      priority: task.priority,
      status,
      archived: !!task.archived,
      workers: s ? s.workers.length : configuredWorkers(task.workers).length,
      activity: activityOf(task, s),
      lastActivityAt: s?.updatedAt || task.updatedAt || task.createdAt,
      elapsedMs,
      notes: task.notes || '',
      supervisorUrl: task.supervisorUrl || '',
      supervisor: task.supervisor || null,
      links: normalizeLinks({ supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers }),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  }

  async function migrateLegacy() {
    if (Object.keys(tasks).length) return;
    let legacy = null;
    try { legacy = await store.loadLegacy?.(); } catch { legacy = null; }
    if (!legacy || (!legacy.links && !legacy.run)) return;
    const links = normalizeLinks(legacy.links || {
      supervisor: legacy.run?.supervisor ? { type: legacy.run.supervisor.targetId || legacy.run.supervisor.type || 'chatgpt', url: legacy.run.supervisor.url, ...(isCli(legacy.run?.supervisor?.targetId) || isCli(legacy.run?.supervisor?.type) ? { projectDir: legacy.run.supervisor.projectDir, model: legacy.run.supervisor.model, ...(legacy.run.supervisor.sessionId ? { sessionId: legacy.run.supervisor.sessionId } : {}), ...(legacy.run.supervisor.id ? { workerId: legacy.run.supervisor.id } : {}) } : {}) } : null,
      supervisorUrl: legacy.run?.supervisor?.url || '',
      workers: Array.isArray(legacy.run?.workers) ? legacy.run.workers.map((w) => ({ type: w.targetId || w.type || 'chatgpt', url: w.url })) : [],
    });
    const task = freshTask({
      id: DEFAULT_TASK_ID,
      name: 'Agent Loop',
      business: TASK_BUSINESSES[0],
      priority: 'normal',
      notes: '',
      supervisorUrl: links.supervisorUrl || legacy.run?.supervisor?.url || '',
      supervisor: links.supervisor,
      workers: links.workers.length ? links.workers : [{ type: 'chatgpt', url: '' }],
    }, now());
    tasks[task.id] = task;
    if (legacy.run) await store.saveRun(task.id, legacy.run).catch(() => {});
    task.log = [{ at: now(), event: 'task.migrated', msg: 'Existing single Agent Loop migrated to the task list' }];
    await saveTasks();
    await log('relay.migrated', 'Existing single Agent Loop migrated to multi-task storage');
  }

  async function init() {
    const stored = await store.load();
    tasks = stored?.tasks && typeof stored.tasks === 'object' ? stored.tasks : {};
    for (const [id, task] of Object.entries(tasks)) {
      task.id = id;
      task.workers = normalizeLinks({ workers: task.workers }).workers.length ? normalizeLinks({ workers: task.workers }).workers : [{ type: 'chatgpt', url: '' }];
      const migratedLinks = normalizeLinks({ supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers });
      task.supervisorUrl = migratedLinks.supervisorUrl;
      task.supervisor = migratedLinks.supervisor;
      task.log = Array.isArray(task.log) ? task.log.slice(-TASK_LOG_LIMIT) : [];
      task.elapsedMs = typeof task.elapsedMs === 'number' ? task.elapsedMs : 0;
    }
    await migrateLegacy();
    const existing = Object.values(tasks).filter((t) => !t.archived);
    await Promise.all(existing.map(async (task) => {
      const run = await store.loadRun(task.id).catch(() => null);
      if (run) {
        const relay = relayFor(task.id);
        await relay.ready();
      }
    }));
  }
  const ready = () => (loaded ||= init().catch((e) => { loaded = null; throw e; }));

  const requireTask = (id) => {
    const task = tasks[id];
    if (!task) throw Error('Agent task not found.');
    if (task.archived) throw Error('This task is archived.');
    return task;
  };

  async function assertAvailable(taskId, links) {
    await ready();
    const wanted = linkKeys(links);
    if (!wanted.size) return;
    for (const other of Object.values(tasks)) {
      if (other.id === taskId || other.archived) continue;
      if (statusOf(other) !== 'running' && statusOf(other) !== 'paused' && statusOf(other) !== 'needs-attention') continue;
      const used = linkKeys({ supervisorUrl: other.supervisorUrl, supervisor: other.supervisor, workers: other.workers });
      for (const key of used) {
        if (wanted.has(key)) {
          const label = key.startsWith('project:') ? 'local project directory' : 'conversation';
          throw Error(`This ${label} is already used by active task “${other.name}”. Stop that task first.`);
        }
      }
    }
  }

  async function create(input = {}) {
    await ready();
    const task = freshTask({ ...input, id: typeof input.id === 'string' && input.id ? input.id : undefined }, now());
    if (input.links) {
      const links = normalizeLinks(input.links);
      task.supervisorUrl = links.supervisorUrl;
      task.supervisor = links.supervisor;
      task.workers = links.workers.length ? links.workers : task.workers;
    }
    tasks[task.id] = task;
    await saveTasks();
    return summarize(task);
  }

  async function ensureTask(id, input = {}) {
    await ready();
    if (tasks[id]) {
      if (tasks[id].archived) {
        tasks[id].archived = false;
        tasks[id].updatedAt = now();
        tasks[id].log = [{ at: now(), event: 'task.reopened', msg: 'Task reopened' }];
        await saveTasks();
      }
      return summarize(tasks[id]);
    }
    return create({ ...input, id });
  }

  async function update(id, patch = {}) {
    await ready();
    const task = requireTask(id);
    const relay = relays.get(id);
    const active = !!relay?.active();
    if ('supervisorUrl' in patch || 'supervisor' in patch || 'workers' in patch || 'links' in patch) {
      if (active) throw Error('Stop the task before changing its team.');
      const links = 'links' in patch ? normalizeLinks(patch.links) : normalizeLinks({
        supervisorUrl: 'supervisorUrl' in patch ? patch.supervisorUrl : task.supervisorUrl,
        supervisor: 'supervisor' in patch ? patch.supervisor : task.supervisor,
        workers: 'workers' in patch ? patch.workers : task.workers,
      });
      if ('supervisorUrl' in patch || 'supervisor' in patch || 'links' in patch) {
        task.supervisorUrl = links.supervisorUrl;
        task.supervisor = links.supervisor;
      }
      if ('workers' in patch || 'links' in patch) task.workers = links.workers.length ? links.workers : [{ type: 'chatgpt', url: '' }];
    }
    if ('name' in patch) { const name = text(patch.name, 120); if (name) task.name = name; }
    if ('business' in patch) { const business = text(patch.business, 80); if (business) task.business = business; }
    if ('priority' in patch && TASK_PRIORITIES.includes(patch.priority)) task.priority = patch.priority;
    if ('notes' in patch) task.notes = String(patch.notes ?? '').slice(0, 20000);
    task.updatedAt = now();
    await saveTasks();
    return summarize(task);
  }

  async function duplicate(id) {
    await ready();
    const source = tasks[id];
    if (!source) throw Error('Agent task not found.');
    const copy = freshTask({
      name: `${source.name} (copy)`.slice(0, 120),
      business: source.business,
      priority: source.priority,
      notes: source.notes,
      supervisorUrl: source.supervisorUrl,
      supervisor: source.supervisor,
      workers: source.workers,
    }, now());
    tasks[copy.id] = copy;
    await saveTasks();
    return summarize(copy);
  }

  async function archive(id) {
    await ready();
    const task = tasks[id];
    if (!task) throw Error('Agent task not found.');
    const relay = relays.get(id);
    if (relay?.active()) await stop(id, 'Task archived');
    task.archived = true;
    task.paused = false;
    task.updatedAt = now();
    if (task.startedAt) { task.elapsedMs = (task.elapsedMs || 0) + Math.max(0, now() - task.startedAt); task.startedAt = null; }
    relays.delete(id);
    await store.removeRun?.(id).catch(() => {});
    await addLog(id, 'task.archived', 'Task archived');
    await saveTasks();
    return summarize(task);
  }

  async function applyLinks(task, links) {
    if (!links) return;
    const normalized = normalizeLinks(links);
    if (normalized.supervisor) { task.supervisorUrl = normalized.supervisorUrl; task.supervisor = normalized.supervisor; }
    if (normalized.workers.length) task.workers = normalized.workers;
    task.updatedAt = now();
    await store.saveLegacyLinks?.(normalizeLinks({ supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers })).catch(() => {});
  }

  async function start(id, { supervisor, workers, links } = {}) {
    await ready();
    const task = requireTask(id);
    const relay = relayFor(id);
    if (relay.active()) throw Error('Agent Loop is already running.');
    await assertAvailable(id, links || { supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers });
    await applyLinks(task, links);
    task.paused = false;
    task.startedAt = now();
    task.updatedAt = now();
    await saveTasks();
    const snap = await relay.start(supervisor, workers);
    await addLog(id, 'relay.started', `Task “${task.name}” started`);
    return snap;
  }

  async function addWorkers(id, preparedWorkers, links) {
    await ready();
    const task = requireTask(id);
    const relay = relayFor(id);
    if (!relay.active()) throw Error('Agent Loop is not running.');
    await assertAvailable(id, links || { supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers });
    await applyLinks(task, links);
    const snap = await relay.addWorkers(preparedWorkers);
    await addLog(id, 'relay.workers-added', `Workers added to “${task.name}”`);
    return snap;
  }

  async function supervisorMessage(id, message) {
    await ready();
    const task = requireTask(id);
    return relayFor(id).supervisorMessage(message);
  }

  async function pause(id) {
    await ready();
    const task = requireTask(id);
    const relay = relayFor(id);
    if (!relay.active() || task.paused) return summarize(task);
    await relay.pause();
    if (task.startedAt) { task.elapsedMs = (task.elapsedMs || 0) + Math.max(0, now() - task.startedAt); task.startedAt = null; }
    task.paused = true;
    task.updatedAt = now();
    await saveTasks();
    await addLog(id, 'task.paused', `Task “${task.name}” paused`);
    return summarize(task);
  }

  async function resume(id) {
    await ready();
    const task = requireTask(id);
    const relay = relayFor(id);
    if (!relay.active() || !task.paused) return summarize(task);
    if (!task.startedAt) task.startedAt = now();
    task.paused = false;
    task.updatedAt = now();
    await saveTasks();
    await relay.resume();
    await addLog(id, 'task.resumed', `Task “${task.name}” resumed`);
    return summarize(task);
  }

  async function stop(id, reason = 'Stopped by you') {
    await ready();
    const task = tasks[id];
    if (!task) return { ok: false, reason: 'task-not-found' };
    const relay = relays.get(id);
    if (task.startedAt) { task.elapsedMs = (task.elapsedMs || 0) + Math.max(0, now() - task.startedAt); task.startedAt = null; }
    task.paused = false;
    task.updatedAt = now();
    let snap = null;
    if (relay) snap = await relay.stop(reason);
    await saveTasks();
    await addLog(id, 'task.stopped', `Task “${task.name}” stopped${reason ? `: ${reason}` : ''}`);
    return snap || summarize(task);
  }

  async function stopAll(reason) {
    await ready();
    for (const [id, relay] of relays) if (relay.active()) await stop(id, reason);
  }

  async function kickAll() {
    await ready();
    await Promise.all([...relays.values()].map((relay) => relay.kick().catch(() => {})));
  }

  function list({ includeArchived = false } = {}) {
    return Object.values(tasks)
      .filter((t) => includeArchived || !t.archived)
      .map(summarize)
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  }

  function get(id) {
    const task = tasks[id];
    if (!task) return null;
    return { ...summarize(task), log: clone(task.log || []).slice(-50).reverse(), links: normalizeLinks({ supervisorUrl: task.supervisorUrl, supervisor: task.supervisor, workers: task.workers }), snapshot: snapshotRaw(id) };
  }

  const taskOfAgent = (agentId) => {
    for (const [id, relay] of relays) if (relay.owns(agentId)) return id;
    return null;
  };
  const relayOfAgent = (agentId) => {
    for (const relay of relays.values()) if (relay.owns(agentId)) return relay;
    return null;
  };

  async function onSample(agentId, sample) {
    const relay = relayOfAgent(agentId);
    if (!relay) return false;
    await relay.onSample(agentId, sample);
    return true;
  }
  async function onAgentChanged(agentId) {
    const relay = relayOfAgent(agentId);
    if (!relay) return false;
    await relay.onAgentChanged(agentId);
    return true;
  }
  const owns = (agentId) => !!relayOfAgent(agentId);
  const ownsActive = (agentId) => {
    for (const relay of relays.values()) if (relay.owns(agentId)) return true;
    return false;
  };
  const canSend = (agentId) => !!relayOfAgent(agentId)?.canSend(agentId);
  const active = () => [...relays.values()].some((relay) => relay.active());
  const isSupervisor = (agentId) => [...relays.values()].some((relay) => relay.active() && relay.snapshot()?.supervisor?.id === agentId);
  const snapshots = () => [...relays.values()].map((relay) => relay.snapshot()).filter(Boolean);
  const snapshotFor = (id) => relays.get(id)?.snapshot() || null;
  const linksFor = (id) => tasks[id] ? normalizeLinks({ supervisorUrl: tasks[id].supervisorUrl, supervisor: tasks[id].supervisor, workers: tasks[id].workers }) : null;
  const activeTask = (id) => !!relays.get(id)?.active();
  const stopAgent = (agentId, reason) => { const id = taskOfAgent(agentId); return id ? stop(id, reason) : null; };

  return {
    ready, create, ensureTask, update, duplicate, archive, start, addWorkers, supervisorMessage,
    pause, resume, stop, stopAll, kickAll, list, get, assertAvailable,
    onSample, onAgentChanged, owns, ownsActive, canSend, active, isSupervisor,
    snapshots, snapshotFor, linksFor, activeTask, stopAgent, taskOfAgent, addLog, saveTasks,
  };
}
