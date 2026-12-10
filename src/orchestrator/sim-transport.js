// Simulated agent transport — the in-process mock conversation environment for orchestration.
// Nothing here touches a browser or a real AI service. Responses are generated locally.
//
// Per-agent behaviour script (all optional):
//   latencyMs        delay before a dispatch is acknowledged / a response completes
//   failBeforeSend   number of initial dispatches that fail retryably WITHOUT sending
//   hardFail         dispatches fail non-retryably without sending
//   unknownOnce      first dispatch returns an unknown outcome (sent? cannot tell)
//   limitAfter       after N responses, report a usage limit
//   respond(task)    custom response text; default marks every checklist item DONE
//   review(task)     supervisor verdicts, e.g. () => 'APPROVED' or 'REWORK: add tests'
//   conversationLimitAfter  after N sent messages the conversation is "full": further dispatches
//                    fail BEFORE sending with code 'conversation-limit' (like a disabled composer)
//   plan(task)       planning response (SUBTASK lines); default: one subtask per checklist item
//   answer(task)     answer to an information request; default: a generic mock answer
//   extra(task)      extra structured lines appended to a work response (CONTRACT/DECISION/REQUEST/REF/TEST)
//   gate             a Promise the response waits for (to hold an agent "busy" in tests)
// Behaviours are keyed by CONVERSATION key (an agent's identity can move to a new conversation).

export class SimulatedTransport {
  constructor(behaviours = {}) {
    this.simulated = true;
    this.behaviours = behaviours;
    this.sent = [];        // every message that "reached" an agent, in order
    this.attempts = {};    // dispatch attempts per task id
    this.responses = {};   // per agent count
    this.pending = new Map();
    this.concurrent = 0;
    this.maxConcurrent = 0;
    this.sentPerAgent = {};
    this.replacements = 0;
  }

  /** A fresh mock conversation for an agent whose conversation is full (mock only). */
  async createReplacement(agentId, meta = {}) {
    this.replacements += 1;
    const id = `${agentId.split('~')[0]}~${this.replacements + 1}`;
    const { conversationLimitAfter, ...rest } = this.behaviours[agentId] || {};
    this.behaviours[id] = { ...rest };
    return { id, name: `${meta.name || agentId} (cont.)` };
  }

  async dispatch(agentId, task) {
    const b = this.behaviours[agentId] || {};
    this.attempts[task.id] = (this.attempts[task.id] || 0) + 1;
    this.concurrent += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      await delay(b.latencyMs ?? 5);
      if (b.hardFail) return { status: 'failed', sent: false, retryable: false, code: 'input-unavailable' };
      if (b.conversationLimitAfter != null && (this.sentPerAgent[agentId] || 0) >= b.conversationLimitAfter) return { status: 'failed', sent: false, retryable: false, code: 'conversation-limit' };
      if ((b.failBeforeSend || 0) >= this.attempts[task.id]) return { status: 'failed', sent: false, retryable: true, code: 'tab-loading' };
      if (b.unknownOnce && !b._unknownUsed) { b._unknownUsed = true; this.sent.push({ agentId, taskId: task.id, maybe: true }); return { status: 'unknown', code: 'unknown-outcome' }; }
      this.sent.push({ agentId, taskId: task.id, command: task.command });
      this.sentPerAgent[agentId] = (this.sentPerAgent[agentId] || 0) + 1;
      this.pending.set(task.id, { agentId, task });
      return { status: 'sent' };
    } finally {
      this.concurrent -= 1;
    }
  }

  async awaitResponse(agentId, { id }) {
    const b = this.behaviours[agentId] || {};
    const p = this.pending.get(id);
    this.pending.delete(id);
    await delay(b.latencyMs ?? 5);
    this.responses[agentId] = (this.responses[agentId] || 0) + 1;
    if (b.limitAfter != null && this.responses[agentId] > b.limitAfter) return { state: 'limit' };
    if (b.timeout) return { state: 'timeout' };
    if (b.gate) await b.gate;
    const task = p?.task || { checklist: [] };
    if (task.kind === 'review' || String(task.command || '').startsWith('REVIEW ')) return { state: 'complete', text: `${b.review ? b.review(task) : 'APPROVED'}\nDONE: verdict` };
    if (task.kind === 'plan') return { state: 'complete', text: b.plan ? b.plan(task) : 'SUBTASK main: Implementation | implementation complete' };
    if (task.kind === 'comm') return { state: 'complete', text: b.answer ? b.answer(task) : `ANSWER: mock answer to ${task.id}` };
    if (b.respond) return { state: 'complete', text: b.respond(task) };
    const done = (task.checklist || []).map((i) => `DONE: ${i.text}`);
    const extra = b.extra ? b.extra(task) : '';
    return { state: 'complete', text: [...done, extra].filter(Boolean).join('\n') };
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
