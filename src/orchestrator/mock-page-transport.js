import { canOrchestrate, canReadResponseText, classifyUrl } from '../lib/policy.js';
import { ConversationMonitor, observeMockConversation } from './conversation-state.js';

// Autonomous observation and dispatch are available only on the owned mock fixture.
export class MockPageTransport {
  constructor({ getAgent, submit, adapter, responseTimeoutMs = 8000, stableMs = 150, onState }) {
    this.simulated = true;
    this.getAgent = getAgent;
    this.submit = submit;
    this.adapter = adapter;
    this.responseTimeoutMs = responseTimeoutMs;
    this.stableMs = stableMs;
    this.monitor = new ConversationMonitor({ publish: onState });
    this.pending = new Map();
    this.preparing = new Set();
  }

  async dispatch(agentId, task, meta = {}) {
    if (this.pending.has(agentId) || this.preparing.has(agentId)) return { status: 'failed', sent: false, retryable: false, code: 'busy' };
    this.preparing.add(agentId);
    try {
      return await this.#dispatch(agentId, task, meta);
    } finally {
      this.preparing.delete(agentId);
    }
  }

  async #dispatch(agentId, task, meta) {
    const agent = await this.getAgent(agentId);
    if (!agent) return { status: 'failed', sent: false, retryable: false, code: 'agent-not-found' };
    if (!canOrchestrate(agent.targetId)) return { status: 'failed', sent: false, retryable: false, code: 'orchestration-live-disabled' };
    const tab = await this.#tab(agent);
    if (!tab || tab.discarded || tab.status === 'loading') {
      const code = !tab ? 'tab-closed' : tab.discarded ? 'tab-discarded' : 'tab-loading';
      const monitorId = meta.agentId || agentId;
      const id = this.monitor.begin(monitorId);
      this.monitor.advance(monitorId, id, tab?.status === 'loading' ? 'LOADING' : 'DISCONNECTED', code);
      return { status: 'failed', sent: false, retryable: !!tab, code };
    }
    const url = new URL(agent.conversationUrl);
    const monitorId = meta.agentId || agentId;
    const id = this.monitor.begin(monitorId);
    const advance = (state, reason) => this.monitor.advance(monitorId, id, state, reason);
    const scope = { origin: url.origin, path: url.pathname };
    let baseline;
    try {
      baseline = await this.adapter.runInTab(tab.id, observeMockConversation, [{ ...scope, stage: 'baseline' }]);
    } catch {
      advance('DISCONNECTED', 'observer-unavailable');
      return { status: 'failed', sent: false, retryable: false, code: 'observer-unavailable' };
    }
    if (baseline.state !== 'IDLE') {
      advance(baseline.state, baseline.reason);
      return { status: 'failed', sent: false, retryable: false, code: baseline.reason };
    }
    if (meta.canDispatch && !meta.canDispatch()) {
      advance('STOPPED', 'dispatch-paused');
      return { status: 'deferred', sent: false };
    }
    const message = [task.command, ...(task.checklist?.length ? ['Checklist:', ...task.checklist.map((i) => `- ${i.text}`)] : [])].join('\n');
    let r;
    try {
      r = await this.submit(agentId, message);
    } catch {
      advance('UNKNOWN', 'dispatch-interrupted');
      advance('NEEDS_REVIEW', 'dispatch-interrupted');
      return { status: 'unknown', code: 'dispatch-interrupted' };
    }
    if (r.status === 'verified') {
      this.pending.set(agentId, { taskId: task.id, advance, tabId: tab.id, scope, baseline });
      advance('SUBMITTED');
      advance('WAITING_FOR_RESPONSE');
      return { status: 'sent' };
    }
    if (r.status === 'unknown') {
      advance('UNKNOWN', r.code);
      advance('NEEDS_REVIEW', r.code);
      return { status: 'unknown', code: r.code };
    }
    advance(r.code === 'stopped' ? 'STOPPED' : 'BLOCKED', r.code);
    return { status: 'failed', sent: false, retryable: ['busy', 'tab-loading', 'tab-discarded'].includes(r.code), code: r.code };
  }

  async awaitResponse(agentId, { id }) {
    const agent = await this.getAgent(agentId);
    if (!agent || !canReadResponseText(agent.targetId)) return { state: 'error', error: 'response reading not permitted' };
    const cycle = this.pending.get(agentId);
    if (cycle?.taskId !== id) return { state: 'error', error: 'conversation-cycle-mismatch' };
    const { advance, tabId, scope, baseline } = cycle;
    const deadline = Date.now() + this.responseTimeoutMs;
    try {
      for (const [stage, next] of [['progress', 'WORKING'], ['completion', 'VERIFYING_COMPLETION'], ['ready', 'READY']]) {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw new Error('observation-timeout');
        const evidence = await this.adapter.runInTab(tabId, observeMockConversation, [{
          ...scope, documentId: baseline.documentId, baseline: baseline.accepted, stage, timeoutMs, stableMs: this.stableMs,
        }]);
        if (evidence.state !== next) throw new Error(evidence.reason || 'ambiguous-observation');
        if (next !== 'READY') advance(next);
      }
      const result = await this.adapter.runInTab(tabId, readMockResult, [scope, baseline.documentId, baseline.accepted + 1]);
      if (result == null) throw new Error('mock-result-unavailable');
      advance('READY');
      return { state: 'complete', text: result };
    } catch (error) {
      const reason = error?.code || error?.message || 'observer-interrupted';
      advance('NEEDS_REVIEW', reason);
      return { state: 'needs-review', error: reason };
    } finally {
      this.pending.delete(agentId);
    }
  }

  async #tab(agent) {
    const shows = (tab) => {
      const c = classifyUrl(tab?.url || '');
      return c.ok && c.canonicalUrl === agent.conversationUrl && canOrchestrate(c.targetId);
    };
    const tab = await this.adapter.getTab(agent.tabId);
    if (shows(tab)) return tab;
    const matches = (await this.adapter.findTabsByCanonicalUrl(agent.conversationUrl)).filter(shows);
    return matches.length === 1 ? matches[0] : null;
  }
}

// This fixture-owned scheduler result is separate from the rendered conversation.
function readMockResult(scope, documentId, cycle) {
  if (location.origin !== scope.origin || location.pathname !== scope.path ||
      !['localhost', '127.0.0.1'].includes(location.hostname)) return null;
  const data = document.querySelector('[data-drvo-mock-state]')?.dataset;
  if (data?.documentId !== documentId || Number(data.accepted) !== cycle ||
      Number(data.finished) !== cycle || data.busy === 'true') return null;
  return data.mockResult ?? null;
}
