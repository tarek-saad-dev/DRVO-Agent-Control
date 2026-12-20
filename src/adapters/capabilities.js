// Adapter capability model. Every adapter declares, per capability, whether it is actually
// supported. The UI and the orchestrator read ONLY from these declarations, so an unsupported
// capability can never be shown or used as available.
//
// support:  'yes' | 'limited' | 'no' | 'not-implemented'
// approval: 'none' | 'per-send' (operator confirms each send) | 'operator' (operator decision on exceptions)
import { CHATGPT_AUTO_CONTINUE } from '../lib/auto-continue-policy.js';
import { CHANNEL } from '../build-info.js';

export const CAPABILITIES = [
  { id: 'associateConversation', label: 'Existing conversation association' },
  { id: 'submitCommand', label: 'Explicitly authorized command submission' },
  { id: 'conversationStatus', label: 'Conversation status' },
  { id: 'readResponse', label: 'Read response content' },
  { id: 'taskContext', label: 'Task context (checklists, results)' },
  { id: 'checkpoints', label: 'Persistent checkpoints' },
  { id: 'availability', label: 'Agent availability' },
  { id: 'autonomousExecution', label: 'Supported autonomous execution' },
  { id: 'errorRecovery', label: 'Error recovery' },
  // Phase 02
  { id: 'preparedInstructions', label: 'Prepared task instructions' },
  { id: 'operatorResults', label: 'Operator-provided results & review evidence' },
  { id: 'agentCommunication', label: 'Agent-to-agent communication' },
  { id: 'contextHandover', label: 'Context handover to a replacement conversation' },
  { id: 'paidExecution', label: 'Paid API execution' },
  // v0.2.5 Auto Continue: may DRVO submit a continuation prompt without a per-send operator approval?
  { id: 'unattendedSubmission', label: 'Unattended continuation submission (Auto Continue)' },
];

const cap = (support, approval = 'none', note = '') => ({ support, approval, note });

export const ADAPTERS = Object.freeze({
  'chrome-chatgpt': {
    id: 'chrome-chatgpt',
    category: 'Chrome ChatGPT Adapter',
    label: 'ChatGPT in your Chrome (extension)',
    targets: ['chatgpt'],
    live: true,
    status: 'available',
    capabilities: {
      associateConversation: cap('yes', 'none', 'Binds to an existing chatgpt.com/c/... tab by URL; restores after restart.'),
      submitCommand: cap('yes', 'per-send', 'One send per command; live toggle + per-send confirmation + 30 s interval.'),
      conversationStatus: cap('limited', 'none', 'Tab/binding state and pre-send checks (signed out, limits, draft, generating). No reply status.'),
      readResponse: cap('yes', 'none', 'Bounded (Auto Pilot): the last assistant reply only, captured once after a verified completed cycle for local + central storage and supervision-packet routing. Never streamed, never during generation.'),
      taskContext: cap('no', 'none', 'Requires reading replies; not permitted.'),
      checkpoints: cap('yes', 'none', 'In-flight markers survive restarts; interrupted sends become needs-review.'),
      availability: cap('limited', 'none', 'Known from tab state and pre-send checks only.'),
      autonomousExecution: cap('no', 'none', 'Disabled: no unattended loops against the ChatGPT web UI.'),
      errorRecovery: cap('yes', 'operator', 'Never resends; unknown outcomes need an operator decision.'),
      preparedInstructions: cap('yes', 'per-send', 'DRVO prepares each task instruction and associates it with its task; the operator confirms every send.'),
      operatorResults: cap('yes', 'operator', 'The operator records results, claimed criteria and review verdicts with evidence (replies are never read by DRVO).'),
      agentCommunication: cap('yes', 'none', 'Auto Pilot (per-agent opt-in) sends prepared mission units and feeds captured replies back to the orchestrator as supervision packets; the orchestrator alone routes every next step. Task messaging stays operator-mediated.'),
      contextHandover: cap('limited', 'per-send', 'DRVO generates the complete handover; the operator opens the new conversation and confirms the send.'),
      paidExecution: cap('no', 'none', 'Uses your existing ChatGPT subscription in Chrome; no API billing.'),
      unattendedSubmission: CHATGPT_AUTO_CONTINUE,
    },
  },
  'chrome-freebuff': {
    id: 'chrome-freebuff',
    category: 'Chrome Freebuff Adapter',
    label: 'Freebuff in your Chrome (extension)',
    targets: ['freebuff'],
    live: true,
    status: 'available',
    capabilities: {
      associateConversation: cap('yes', 'none', 'Binds to an existing freebuff.com/?thread=... tab by URL; restores after restart.'),
      submitCommand: cap('yes', 'per-send', 'One send per command; live toggle + per-send confirmation + 30 s interval.'),
      conversationStatus: cap('limited', 'none', 'Tab/binding state and pre-send checks (signed out, limits, draft, generating). No reply status.'),
      readResponse: cap('yes', 'none', 'Bounded (Auto Pilot): the last assistant reply only, captured once after a verified completed cycle for local + central storage and supervision-packet routing. Never streamed, never during generation.'),
      taskContext: cap('no', 'none', 'Requires reading replies; not permitted.'),
      checkpoints: cap('yes', 'none', 'In-flight markers survive restarts; interrupted sends become needs-review.'),
      availability: cap('limited', 'none', 'Known from tab state and pre-send checks only.'),
      autonomousExecution: cap('no', 'none', 'Disabled: no unattended loops against the Freebuff web UI.'),
      errorRecovery: cap('yes', 'operator', 'Never resends; unknown outcomes need an operator decision.'),
      preparedInstructions: cap('yes', 'per-send', 'DRVO prepares each task instruction and associates it with its task; the operator confirms every send.'),
      operatorResults: cap('yes', 'operator', 'The operator records results, claimed criteria and review verdicts with evidence (replies are never read by DRVO except bounded capture).'),
      agentCommunication: cap('yes', 'none', 'Auto Pilot (per-agent opt-in) sends prepared mission units and feeds captured replies back to the orchestrator as supervision packets; the orchestrator alone routes every next step. Task messaging stays operator-mediated.'),
      contextHandover: cap('limited', 'per-send', 'DRVO generates the complete handover; the operator opens the new conversation and confirms the send.'),
      paidExecution: cap('no', 'none', 'Uses your existing Freebuff session in Chrome; no API billing.'),
      unattendedSubmission: CHATGPT_AUTO_CONTINUE,
    },
  },
  'chrome-gemini': {
    id: 'chrome-gemini',
    category: 'Chrome Gemini Adapter',
    label: 'Gemini in your Chrome (extension)',
    targets: ['gemini'],
    live: true,
    status: 'available',
    capabilities: {
      associateConversation: cap('yes', 'none', 'Binds to an existing gemini.google.com/app/<id> tab by URL; restores after restart.'),
      submitCommand: cap('yes', 'per-send', 'One send per command; live toggle + per-send confirmation + 30 s interval.'),
      conversationStatus: cap('limited', 'none', 'Tab/binding state and pre-send checks (signed out, limits, draft, generating). No reply status.'),
      readResponse: cap('yes', 'none', 'Bounded (Auto Pilot): the last assistant reply only, captured once after a verified completed cycle for local + central storage and supervision-packet routing. Never streamed, never during generation.'),
      taskContext: cap('no', 'none', 'Requires reading replies; not permitted.'),
      checkpoints: cap('yes', 'none', 'In-flight markers survive restarts; interrupted sends become needs-review.'),
      availability: cap('limited', 'none', 'Known from tab state and pre-send checks only.'),
      autonomousExecution: cap('no', 'none', 'Disabled: no unattended loops against the Gemini web UI.'),
      errorRecovery: cap('yes', 'operator', 'Never resends; unknown outcomes need an operator decision.'),
      preparedInstructions: cap('yes', 'per-send', 'DRVO prepares each task instruction and associates it with its task; the operator confirms every send.'),
      operatorResults: cap('yes', 'operator', 'The operator records results, claimed criteria and review verdicts with evidence (replies are never read by DRVO except bounded capture).'),
      agentCommunication: cap('yes', 'none', 'Auto Pilot (per-agent opt-in) sends prepared mission units and feeds captured replies back to the orchestrator as supervision packets; the orchestrator alone routes every next step. Task messaging stays operator-mediated.'),
      contextHandover: cap('limited', 'per-send', 'DRVO generates the complete handover; the operator opens the new conversation and confirms the send.'),
      paidExecution: cap('no', 'none', 'Uses your existing Gemini subscription in Chrome; no API billing.'),
      unattendedSubmission: CHATGPT_AUTO_CONTINUE,
    },
  },
  'mock-page': {
    id: 'mock-page',
    category: 'Local Mock Adapter',
    label: 'Local mock conversation pages (127.0.0.1, development builds only)',
    targets: ['mock'],
    live: false,
    status: CHANNEL === 'dev' ? 'available' : 'not-in-release',
    capabilities: {
      associateConversation: cap('yes', 'none', 'Binds to locally served mock conversation tabs.'),
      submitCommand: cap('yes', 'none', 'Real engine against a local page.'),
      conversationStatus: cap('yes'),
      readResponse: cap('yes', 'none', 'Locally owned mock page only.'),
      taskContext: cap('yes'),
      checkpoints: cap('yes'),
      availability: cap('yes'),
      autonomousExecution: cap('yes', 'none', 'Simulation only.'),
      errorRecovery: cap('yes'),
      preparedInstructions: cap('yes'),
      operatorResults: cap('yes'),
      agentCommunication: cap('yes', 'none', 'Simulation only.'),
      contextHandover: cap('no', 'none', 'Mock pages cannot create replacement conversations.'),
      paidExecution: cap('no'),
      unattendedSubmission: cap('yes', 'none', 'Local mock pages only: Auto Continue submits the continuation prompt itself.'),
    },
  },
  'mock-virtual': {
    id: 'mock-virtual',
    category: 'Local Mock Adapter',
    label: 'Virtual mock agents (in-process, no browser)',
    targets: [],
    live: false,
    status: 'available',
    capabilities: {
      associateConversation: cap('no', 'none', 'Virtual agents have no conversation.'),
      submitCommand: cap('yes'),
      conversationStatus: cap('yes'),
      readResponse: cap('yes', 'none', 'Generated locally.'),
      taskContext: cap('yes'),
      checkpoints: cap('yes'),
      availability: cap('yes'),
      autonomousExecution: cap('yes', 'none', 'Simulation only.'),
      errorRecovery: cap('yes', 'none', 'Includes automatic context handover into a replacement conversation (same agent identity).'),
      preparedInstructions: cap('yes'),
      operatorResults: cap('yes'),
      agentCommunication: cap('yes', 'none', 'Simulation only.'),
      contextHandover: cap('yes', 'none', 'Automatic in simulation.'),
      paidExecution: cap('no'),
      unattendedSubmission: cap('no', 'none', 'Virtual agents have no conversation to continue.'),
    },
  },
  'official-api': {
    id: 'official-api',
    category: 'Official API Adapter',
    label: 'Official API adapter (interface only)',
    targets: [],
    live: true,
    status: 'not-configured',
    capabilities: Object.fromEntries(
      ['associateConversation', 'submitCommand', 'conversationStatus', 'readResponse', 'taskContext', 'checkpoints', 'availability', 'autonomousExecution', 'errorRecovery', 'preparedInstructions', 'operatorResults', 'agentCommunication', 'contextHandover', 'paidExecution', 'unattendedSubmission']
        .map((k) => [k, cap('not-implemented', 'none', 'Interface defined; no implementation, credentials or paid resources configured. Cannot attach to existing ChatGPT web conversations.')]),
    ),
  },
});

export const adapterForTarget = (targetId) => Object.values(ADAPTERS).find((a) => a.targets.includes(targetId)) || null;

/** True only when the capability is fully supported AND the adapter is usable. */
export function supports(adapterId, capability) {
  const a = ADAPTERS[adapterId];
  return !!a && a.status === 'available' && a.capabilities[capability]?.support === 'yes';
}

/** Display model for a capability cell: never claims availability for anything not supported. */
export function capabilityCell(adapterId, capability) {
  const a = ADAPTERS[adapterId];
  const c = a?.capabilities[capability];
  if (!a || !c) return { text: 'Not supported', available: false, cls: 'no' };
  if (a.status !== 'available') return { text: 'Not available', available: false, cls: 'na', note: c.note };
  const map = { yes: ['Supported', true, 'yes'], limited: ['Limited', true, 'limited'], no: ['Not supported', false, 'no'], 'not-implemented': ['Not implemented', false, 'na'] };
  const [text, available, cls] = map[c.support] || ['Not supported', false, 'no'];
  return { text: c.approval !== 'none' && available ? `${text} · approval: ${c.approval}` : text, available, cls, note: c.note };
}

/**
 * Official API adapter — OPTIONAL interface (Phase 02). Never a mandatory dependency: the
 * orchestration engine works without it, and it never replaces existing ChatGPT conversations
 * (API conversations are separate from ChatGPT web chats).
 *
 * An implementation must use documented official APIs only, declare its capabilities in
 * ADAPTERS['official-api'], and stay inert until ALL of these are explicitly provided by the user:
 *   enabled: true, costAuthorized: true (paid execution approved), credentials (supplied by the
 *   user at runtime — DRVO never requests, stores or reads browser credentials).
 * This build ships the interface only: every method rejects, nothing is billed, nothing is created.
 *
 *   interface OfficialApiAdapter {
 *     id: 'official-api'; simulated: false;
 *     capabilities(): CapabilityMap
 *     estimateCost(task): Promise<{ currency, max }>      // must be shown before any paid run
 *     createConversation(agent): Promise<{ key }>
 *     dispatch(conversationKey, task, meta): Promise<{ status: 'sent'|'failed'|'unknown', ... }>
 *     awaitResponse(conversationKey, task, meta): Promise<{ state, text }>
 *   }
 */
export class OfficialApiAdapter {
  constructor({ enabled = false, costAuthorized = false, credentials = null } = {}) {
    this.id = 'official-api';
    this.simulated = false; // the orchestrator refuses non-simulated transports in this build
    this.config = { enabled: !!enabled, costAuthorized: !!costAuthorized, hasCredentials: !!credentials };
  }
  capabilities() { return ADAPTERS['official-api'].capabilities; }
  #inert() { return Promise.reject(new Error('official-api-not-configured')); }
  estimateCost() { return this.#inert(); }
  createConversation() { return this.#inert(); }
  dispatch() { return this.#inert(); }
  awaitResponse() { return this.#inert(); }
}
