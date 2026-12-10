const NEXT = {
  SUBMITTING: 'SUBMITTED',
  SUBMITTED: 'WAITING_FOR_RESPONSE',
  WAITING_FOR_RESPONSE: 'WORKING',
  WORKING: 'VERIFYING_COMPLETION',
  VERIFYING_COMPLETION: 'READY',
  UNKNOWN: 'NEEDS_REVIEW',
};
const INTERRUPTIONS = new Set(['DISCONNECTED', 'LOADING', 'BLOCKED', 'UNKNOWN', 'NEEDS_REVIEW', 'STOPPED']);
const ACTIVE = new Set(['SUBMITTING', 'SUBMITTED', 'WAITING_FOR_RESPONSE', 'WORKING', 'VERIFYING_COMPLETION']);

/** Agent-local lifecycle. Transports supply evidence; the scheduler still owns task outcomes. */
export class ConversationMonitor {
  constructor({ now = Date.now, publish = () => {} } = {}) {
    this.now = now;
    this.publish = publish;
    this.agents = new Map();
  }

  begin(agentId) {
    const previous = this.agents.get(agentId);
    if (ACTIVE.has(previous?.state)) throw new Error('conversation cycle already active');
    const cycleId = crypto.randomUUID();
    this.agents.set(agentId, { cycleId, completed: previous?.completed ?? 0, state: 'IDLE', since: this.now() });
    this.advance(agentId, cycleId, 'SUBMITTING');
    return cycleId;
  }

  advance(agentId, cycleId, state, reason = null) {
    const a = this.agents.get(agentId);
    if (!a || a.cycleId !== cycleId) return false;
    const valid = (a.state === 'IDLE' && state === 'SUBMITTING') || NEXT[a.state] === state ||
      (ACTIVE.has(a.state) && INTERRUPTIONS.has(state));
    if (!valid) return false;
    const transition = { from: a.state, state, at: this.now(), reason };
    Object.assign(a, { state, since: transition.at, reason, transition });
    if (state === 'READY') a.completed++;
    this.publish({ agentId, cycleId, ...transition });
    return true;
  }

  snapshot() {
    return structuredClone(Object.fromEntries(this.agents));
  }
}

/** Serializable observer for the owned fixture. No conversation message nodes are inspected. */
export function observeMockConversation({ origin, path, documentId, baseline, stage, timeoutMs = 8000, stableMs = 150 }) {
  const root = document.querySelector('[data-drvo-mock-state]');
  const bound = () => location.origin === origin && location.pathname === path &&
    ['localhost', '127.0.0.1'].includes(location.hostname) && root?.isConnected &&
    (!documentId || root.dataset.documentId === documentId);
  const sample = () => {
    if (!bound()) return { state: 'DISCONNECTED', reason: 'conversation-changed' };
    const data = root.dataset;
    if (!navigator.onLine || data.online === 'false') return { state: 'BLOCKED', reason: 'network-offline' };
    if (data.error) return { state: 'BLOCKED', reason: 'conversation-error' };
    if (data.loading === 'true') return { state: 'LOADING', reason: 'tab-loading' };
    if (data.approval === 'required') return { state: 'BLOCKED', reason: 'approval-required' };
    const composer = root.querySelector('[role="textbox"][contenteditable="true"]');
    const busy = data.busy === 'true' || !!root.querySelector('[data-testid="stop-button"], [aria-label="Stop streaming"]');
    const send = root.querySelector('button[type="submit"], [data-testid="send-button"]');
    const draft = !!composer?.textContent.trim() || (!!send && !send.matches(':disabled,[aria-disabled="true"]'));
    const started = Number(data.started);
    const finished = Number(data.finished);
    const accepted = Number(data.accepted);
    const ready = !!composer?.checkVisibility({ checkVisibilityCSS: true }) && data.sendAvailable === 'true' && !busy && !draft;
    return { documentId: data.documentId, accepted, started, finished, busy, ready,
      reason: busy ? 'response-in-progress' : draft ? 'draft-present' : ready ? null : 'composer-or-send-unavailable' };
  };

  if (stage === 'baseline') {
    const s = sample();
    if (s.state) return s;
    const idle = s.ready && s.accepted === s.started && s.started === s.finished;
    return { ...s, state: idle ? 'IDLE' : 'BLOCKED', reason: s.reason || (idle ? null : 'previous-cycle-pending') };
  }

  return new Promise((resolve) => {
    let stable;
    let deadline;
    const observer = new MutationObserver(check);
    const finish = (result) => {
      observer.disconnect();
      window.removeEventListener('offline', check);
      window.removeEventListener('popstate', check);
      clearTimeout(stable);
      clearTimeout(deadline);
      resolve(result);
    };
    const qualifies = (s) => s.accepted === baseline + 1 && s.started === s.accepted && s.finished === s.started && s.ready;
    function check() {
      const s = sample();
      if (s.state && s.state !== 'LOADING') return finish(s);
      if (s.accepted > baseline + 1 || s.started > s.accepted || s.finished > s.started) return finish({ state: 'UNKNOWN', reason: 'unexpected-cycle' });
      if (stage === 'progress' && s.started === baseline + 1) return finish({ state: 'WORKING' });
      if (stage === 'completion' && s.started === baseline + 1 && s.finished === s.started) return finish({ state: 'VERIFYING_COMPLETION' });
      if (stage !== 'ready') return;
      clearTimeout(stable);
      if (qualifies(s)) stable = setTimeout(() => {
        if (qualifies(sample())) finish({ state: 'READY' });
      }, stableMs);
    }
    if (!bound()) return finish({ state: 'DISCONNECTED', reason: 'conversation-changed' });
    observer.observe(root, { attributes: true, childList: true, characterData: true, subtree: true });
    window.addEventListener('offline', check);
    window.addEventListener('popstate', check);
    deadline = setTimeout(() => finish({ state: 'NEEDS_REVIEW', reason: 'observation-timeout' }), timeoutMs);
    check();
  });
}
