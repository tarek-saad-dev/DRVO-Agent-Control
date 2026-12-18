import { classifyUrl, sameConversation, pagePathForUrl } from './policy.js';
import { resolveBinding, connectionFromCode } from './binding.js';
import { sampleReadiness } from './readiness.js';
import { attachReadinessObserver, detachReadinessObserver } from '../adapters/readiness-observer.js';
import { selectorsForTarget } from '../adapters/page-agent.js';

export const HINT_TYPE = 'readiness.hint';
const SESSION_KEY = 'promptReadiness';

/** True when a page hint belongs to the observer we attached for this agent. */
export function hintAccepted(session, sender, payload) {
  if (!session || payload?.type !== HINT_TYPE) return false;
  if (!sender?.tab || typeof sender.tab.id !== 'number') return false;
  if (payload.token !== session.token) return false;
  if (sender.tab.id !== session.tabId) return false;
  const tabUrl = sender.tab.url || sender.url || '';
  const classified = classifyUrl(tabUrl);
  if (!classified.ok) return false;
  return sameConversation(classified, session.conversationUrl);
}

export function createReadinessMonitor({
  adapter,
  getAgents,
  getAgent,
  isBusy,
  publish,
  sample = sampleReadiness,
  turnIdentity = () => false,
  onSample = null,   // (agentId, { status, reason, at }) after every sample (Auto Continue); not awaited
  onOrphanHint = null, // a hint whose token has no session (e.g. after a service-worker restart)
} = {}) {
  const sessions = new Map();
  const inflight = new Map();
  let generation = 0;

  async function write(agentId, entry) {
    const current = {};
    for (const [id, s] of sessions) {
      if (s.status) current[id] = { status: s.status, at: s.at, tabId: s.tabId, conversationId: s.conversationId, generation: s.generation };
    }
    if (entry) current[agentId] = entry;
    else delete current[agentId];
    await publish(current);
  }

  async function setStatus(agentId, status, extra = {}) {
    const s = sessions.get(agentId);
    if (!s) return;
    if (s.status === status && extra.generation === undefined) return;
    s.status = status;
    s.at = extra.at || Date.now();
    await write(agentId, {
      status, at: s.at, tabId: s.tabId, conversationId: s.conversationId, generation: s.generation,
    });
  }

  const normalize = (raw) => {
    const status = typeof raw === 'string' ? raw : raw?.status;
    const reason = typeof raw === 'string' ? null : raw?.reason ?? null;
    const bounded = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
    const turn = () => {
      const out = {};
      if (bounded(raw?.latestUserTurnId)) {
        out.latestUserTurnId = raw.latestUserTurnId;
        if (Array.isArray(raw.latestUserTurnAliases)) out.latestUserTurnAliases = raw.latestUserTurnAliases.filter(bounded).slice(0, 4);
      }
      if (bounded(raw?.latestAssistantTurnId)) {
        out.latestAssistantTurnId = raw.latestAssistantTurnId;
        if (Array.isArray(raw.latestAssistantTurnAliases)) out.latestAssistantTurnAliases = raw.latestAssistantTurnAliases.filter(bounded).slice(0, 4);
      }
      return out;
    };
    return ['READY', 'NOT_READY', 'UNKNOWN'].includes(status)
      ? { status, reason, ...(reason === 'draft-present' && raw?.draft ? { draft: raw.draft } : {}), ...turn() }
      : { status: 'UNKNOWN', reason: 'unrecognized' };
  };
  const notify = (agentId, result) => {
    if (!onSample) return;
    Promise.resolve().then(() => onSample(agentId, { ...result, at: Date.now() })).catch(() => {});
  };

  // One sample in flight per agent. A hint that arrives meanwhile marks the run dirty and is
  // answered by one more sample, so the final published state always reflects the latest UI.
  function sampleAgent(agentId) {
    const cur = inflight.get(agentId);
    if (cur) { cur.dirty = true; return cur.done; }
    const entry = { dirty: false, last: null };
    entry.done = (async () => {
      try {
        do {
          entry.dirty = false;
          const s = sessions.get(agentId);
          if (!s) return entry.last;
          const result = normalize(await sample(agentId, { adapter, getAgent, isBusy, turnIdentity:turnIdentity(agentId) }));
          if (sessions.get(agentId)?.token !== s.token) return entry.last;
          s.reason = result.reason;
          await setStatus(agentId, result.status);
          entry.last = result;
          notify(agentId, result);
        } while (entry.dirty);
        return entry.last;
      } finally {
        if (inflight.get(agentId) === entry) inflight.delete(agentId);
      }
    })();
    inflight.set(agentId, entry);
    return entry.done;
  }

  /** Fresh read-only sample for one agent (used to confirm a transition). */
  async function sampleNow(agentId) {
    if (!sessions.has(agentId)) return { status: 'UNKNOWN', reason: 'not-monitored' };
    // sampleAgent marks an in-flight run dirty, so the answer always comes from a sample started now or later.
    return (await sampleAgent(agentId)) || { status: 'UNKNOWN', reason: 'not-monitored' };
  }

  const current = (agentId) => {
    const s = sessions.get(agentId);
    return s ? { status: s.status, reason: s.reason ?? null, at: s.at } : { status: 'UNKNOWN', reason: 'not-monitored' };
  };

  async function detach(agentId) {
    const s = sessions.get(agentId);
    if (!s) return;
    sessions.delete(agentId);
    inflight.delete(agentId);
    try {
      if (s.tabId != null) await adapter.runInTab(s.tabId, detachReadinessObserver, [{ token: s.token }]);
    } catch { /* tab gone */ }
    await write(agentId, null);
    notify(agentId, { status: 'UNKNOWN', reason: 'observer-detached' });
  }

  async function injectObserver(session, url) {
    try {
      const targetId = session.targetId || classifyUrl(session.conversationUrl).targetId;
      await adapter.runInTab(session.tabId, attachReadinessObserver, [{
        token: session.token, expectedPath: pagePathForUrl(session.conversationUrl), expectedOrigin: url.origin, selectors: selectorsForTarget(targetId),
      }]);
      return true;
    } catch {
      return false;
    }
  }

  async function attach(agent) {
    const bound = await resolveBinding(agent, adapter);
    if (!bound.ok) {
      await detach(agent.id);
      return { ok: false, code: bound.code, connection: connectionFromCode(bound.code) };
    }
    const url = new URL(bound.canonicalUrl);
    const prev = sessions.get(agent.id);
    if (prev && prev.tabId === bound.tab.id && prev.conversationUrl === bound.canonicalUrl) {
      // Same binding: the page observer is idempotent (it dedupes by token), so re-injecting
      // is cheap and also recovers observers lost to a reload, an SPA remount or a failed inject.
      const injected = await injectObserver(prev, url);
      await sampleAgent(agent.id);
      return injected
        ? { ok: true, duplicate: true, token: prev.token }
        : { ok: false, code: 'observer-unavailable', token: prev.token };
    }
    if (prev) await detach(agent.id);
    const token = `${agent.id}:${++generation}`;
    const session = {
      token,
      tabId: bound.tab.id,
      conversationUrl: bound.canonicalUrl,
      conversationId: classifyUrl(bound.canonicalUrl).conversationId,
      targetId: agent.targetId,
      origin: url.origin,
      path: pagePathForUrl(bound.canonicalUrl),
      generation,
      status: 'UNKNOWN',
      at: Date.now(),
    };
    sessions.set(agent.id, session);
    if (!(await injectObserver(session, url))) {
      // Keep the session: the next attach/sync retries the injection instead of skipping it.
      await setStatus(agent.id, 'UNKNOWN');
      return { ok: false, code: 'observer-unavailable' };
    }
    await sampleAgent(agent.id);
    return { ok: true, token };
  }

  async function sync() {
    const agents = await getAgents();
    const live = new Set(agents.map((a) => a.id));
    for (const id of [...sessions.keys()]) if (!live.has(id)) await detach(id);
    for (const a of agents) {
      if (a.connection === 'connected') await attach(a);
      else await detach(a.id);
    }
  }

  async function onHint(payload, sender) {
    if (payload?.type !== HINT_TYPE) return;
    let found = null;
    for (const [agentId, session] of sessions) {
      if (session.token === payload.token) { found = [agentId, session]; break; }
    }
    if (!found) { onOrphanHint?.(payload, sender); return; }
    const [agentId] = found;
    if (!hintAccepted(found[1], sender, payload)) {
      await detach(agentId);
      return;
    }
    await sampleAgent(agentId);
  }

  async function onTabRemoved(tabId) {
    for (const [agentId, s] of sessions) if (s.tabId === tabId) await detach(agentId);
  }

  return { attach, detach, sync, onHint, onTabRemoved, sampleNow, current, sessions };
}

export async function publishReadiness(map) {
  await chrome.storage.session.set({ [SESSION_KEY]: map });
}
