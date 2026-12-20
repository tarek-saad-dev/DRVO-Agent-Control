// Permission and Policy Guard — pure functions, no chrome.* access (unit-testable in Node).
import { adapterForTarget, supports } from '../adapters/capabilities.js';
import { CHANNEL } from '../build-info.js';
import { MISSION_INSTRUCTION_MAX } from './mission-limits.js';

export const APP = { name: 'DRVO Agent Control', version: '0.4.1' };

// Submission targets the controller is allowed to drive.
// `live: true` means a real third-party service: stricter rules apply.
const ALL_TARGETS = [
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    live: true,
    match: (u) => u.protocol === 'https:' && (u.hostname === 'chatgpt.com' || u.hostname === 'chat.openai.com'),
    // /c/<id>  or  /g/<gizmo>/c/<id>  (project / GPT conversations)
    conversationPath: /^\/(?:g\/[^/]+\/)?c\/([A-Za-z0-9-]{8,})$/,
  },
  {
    id: 'freebuff',
    label: 'Freebuff',
    live: true,
    match: (u) => u.protocol === 'https:' && u.hostname === 'freebuff.com',
    // Freebuff keeps the conversation id in ?thread=<id>; /?project=<project> does not change identity.
    conversationQuery: { name: 'thread', pattern: /^[A-Za-z0-9_-]{1,120}$/ },
  },
  {
    id: 'gemini',
    label: 'Gemini',
    live: true,
    match: (u) => u.protocol === 'https:' && u.hostname === 'gemini.google.com',
    // /app/<hex id>. A new chat at /app (no id yet) is not a bindable conversation.
    conversationPath: /^\/app\/([a-f0-9]{8,64})$/i,
  },
  {
    id: 'mock',
    label: 'Local mock',
    live: false,
    match: (u) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'),
    conversationPath: /^\/mock\/c\/([A-Za-z0-9_-]+)$/,
    devOnly: true,
  },
];
// The local mock target exists only in development builds.
export const TARGETS = ALL_TARGETS.filter((t) => CHANNEL === 'dev' || !t.devOnly);

export const LIMITS = {
  maxCommandLength: 4000,
  liveMinIntervalMs: 30_000, // at most one live submission per agent per 30 s
  logMaxEntries: 200,
};

export const DEFAULT_SETTINGS = {
  liveEnabled: false,
  liveAutoConfirm: true,  // live sends need no per-send tick; toggle off in Settings to require it
  armDelayMs: 1500,       // window in which Stop cancels a prepared command
  verifyTimeoutMs: 10_000,
  selectedAgentId: null,
};

/** Classify a URL as a bindable conversation. */
export function classifyUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'invalid-url' }; }
  const target = TARGETS.find((t) => t.match(u));
  if (!target) return { ok: false, reason: 'site-not-allowed' };
  const path = u.pathname.replace(/\/+$/, '');
  let conversationId;
  let pagePath = path;
  if (target.conversationQuery) {
    if (path !== '') return { ok: false, reason: 'not-a-conversation', targetId: target.id };
    conversationId = u.searchParams.get(target.conversationQuery.name);
    if (!conversationId || !target.conversationQuery.pattern.test(conversationId)) return { ok: false, reason: 'not-a-conversation', targetId: target.id };
    pagePath = `/?${target.conversationQuery.name}=${conversationId}`;
  } else {
    const m = path.match(target.conversationPath);
    if (!m) return { ok: false, reason: 'not-a-conversation', targetId: target.id };
    conversationId = m[1];
  }
  return {
    ok: true,
    targetId: target.id,
    live: target.live,
    conversationId,
    path,
    pagePath,
    canonicalUrl: `${u.origin}${pagePath}`,
  };
}

/** Path (+ normalized conversation query for targets such as Freebuff) that the page script must match. */
export function pagePathForUrl(raw) {
  try {
    const c = classifyUrl(raw);
    if (c.ok) return c.pagePath || c.path;
    const u = new URL(raw);
    return u.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

/**
 * Same conversation? Exact match on target + conversation id. The path may differ when a
 * conversation is moved into a ChatGPT Project or the project is renamed (/c/<id> ↔ /g/<slug>/c/<id>).
 */
export function sameConversation(a, b) {
  const x = typeof a === 'string' ? classifyUrl(a) : a;
  const y = typeof b === 'string' ? classifyUrl(b) : b;
  return !!(x?.ok && y?.ok && x.targetId === y.targetId && x.conversationId === y.conversationId);
}

// Orchestration and response reading are decided by the adapter capability declarations
// (src/adapters/capabilities.js): only local mock adapters declare them as supported.
export const canOrchestrate = (targetId) => supports(adapterForTarget(targetId)?.id, 'autonomousExecution');
export const canReadResponseText = (targetId) => supports(adapterForTarget(targetId)?.id, 'readResponse');

/** Origin pattern used for chrome.permissions checks. */
export function permissionPatternFor(raw) {
  const u = new URL(raw);
  return `${u.protocol}//${u.hostname}/*`;
}

export function isLiveTarget(targetId) {
  return !!TARGETS.find((t) => t.id === targetId)?.live;
}

/**
 * Policy decision for a single submission. Returns null when allowed,
 * otherwise an error code from ERRORS.
 */
export function checkSubmissionPolicy({ agent, command, settings, liveConfirmed, now, preparedMission = false }) {
  if (typeof command !== 'string' || !command.trim()) return 'empty-command';
  if (command.length > (preparedMission === true ? MISSION_INSTRUCTION_MAX : LIMITS.maxCommandLength)) return 'command-too-long';
  if (agent.review) return 'needs-review';
  if (isLiveTarget(agent.targetId)) {
    if (!settings.liveEnabled) return 'live-disabled';
    if (liveConfirmed !== true) return 'live-not-confirmed';
    if (agent.lastLiveSubmitAt && now - agent.lastLiveSubmitAt < LIMITS.liveMinIntervalMs) return 'live-rate-limited';
  }
  return null;
}

// Every failure the controller can report, with an operator-facing message.
export const ERRORS = {
  'empty-command': 'Command is empty.',
  'command-too-long': 'Command exceeds the applicable length limit.',
  'needs-review': 'Previous submission outcome is unknown. Check the conversation and acknowledge before sending again.',
  'live-disabled': 'Live ChatGPT submissions are disabled. Enable them in Settings first.',
  'live-not-confirmed': 'Tick “Confirm this single live submission” before sending to a real ChatGPT conversation.',
  'rollover-manual-required': 'Open the replacement ChatGPT conversation yourself, then rebind the agent and approve any new message.',
  'live-rate-limited': 'Live submissions are limited to one per agent every 30 seconds.',
  'busy': 'A command is already in progress for this agent or conversation. Duplicate rejected.',
  'agent-not-found': 'Agent not found.',
  'chrome-unavailable': 'Chrome tab APIs are unavailable.',
  'tab-closed': 'Target tab is closed and no tab shows the bound conversation.',
  'not-open': 'The conversation is not open in any tab. Open it in Chrome and retry.',
  'tab-ambiguous': 'More than one tab shows this conversation. Close the duplicates and retry.',
  'tab-loading': 'Target tab is still loading. Retry when it has finished.',
  'tab-discarded': 'Target tab was discarded by Chrome. Click it to reload, then retry.',
  'url-changed': 'The bound tab no longer shows the expected conversation.',
  'permission-denied': 'Browser permission denied for this site. Grant access in the panel and retry.',
  'signed-out': 'ChatGPT appears to be signed out. Sign in manually in that tab.',
  'input-unavailable': 'Message input not found or disabled.',
  'draft-present': 'The input already contains an unsent draft. Nothing was changed. Send or clear it manually first.',
  'submit-unavailable': 'Send button not available.',
  'response-in-progress': 'The conversation is generating a response. No submission was attempted.',
  'conversation-limit': 'This conversation has reached its maximum length.',
  'limit-not-shown': 'The maximum-length notice is no longer shown in the conversation.',
  'new-chat-button-missing': 'The "Start new chat" button was not found next to the maximum-length notice.',
  'no-replies-found': 'No reply text was found to carry over. Scroll the conversation so its replies are visible, then press Start.',
  'new-chat-not-ready': 'The new chat did not open (or its message box was not empty) in time.',
  'usage-limit': 'A usage limit is shown in this conversation.',
  'network-offline': 'The browser reports no network connection.',
  'insert-mismatch': 'The composer did not contain the expected command. No submission was attempted.',
  'wrong-page': 'Page location changed before submission; nothing was sent.',
  'unknown-outcome': 'Submission was attempted but could not be verified. It will NOT be resent automatically.',
  'stopped': 'Operation stopped by operator before submission. Nothing was sent.',
  'script-error': 'Page script failed before submission.',
  'orchestration-live-disabled': 'Orchestration is limited to local mock agents. Live ChatGPT orchestration is disabled.',
  // Phase 02 (task workflow)
  'wrong-task-association': 'This instruction belongs to a different agent. Nothing was sent.',
  'not-awaiting-send': 'This task step was already sent or is not ready. Duplicate send refused.',
  'not-awaiting-result': 'This task step is not waiting for a result.',
  'orchestration-paused': 'Task work is paused or stopped (global, project or agent). Resume it first.',
  'cross-project-assignment': 'Agents can only work on tasks of their own project.',
  'cross-project-communication': 'Messages can only be exchanged inside one project.',
  'cross-project-dependency': 'Dependencies must stay inside one project.',
  'evidence-required': 'Evidence is required (what you checked, e.g. reply time, PR, test run).',
  'verdict-required': 'Choose Approved or Rework.',
  'acceptance-criteria-required': 'Add at least one acceptance criterion (or subtasks / planning).',
  'supervisor-must-differ': 'The supervisor must be a different agent than the executor.',
  'agent-has-assigned-work': 'This agent has assigned work; reassign or finish it before changing role or project.',
  'dependency-cycle': 'That dependency would create a cycle.',
  'conversation-already-registered': 'This conversation is already bound to an agent.',
  'unknown-project': 'Unknown project.',
  'unknown-agent': 'Unknown agent.',
  'unknown-task': 'Unknown task.',
  'agent-busy': 'The agent is working; wait until it is idle.',
  'task-in-flight': 'A step of this task is in progress; wait before reassigning.',
  'task-step-not-associated': 'This text is a prepared task instruction. Load it from the task (Load instruction) so the send is recorded with its task.',
  'storage-near-full': 'Local storage is nearly full. Export and clean up history (Settings → History retention) before sending.',
  // v0.2.5 Auto Continue
  'autocontinue-disabled': 'Turn on Auto Continue for this agent first.',
  'autocontinue-already-running': 'Auto Continue is already running for this agent.',
  'autocontinue-not-running': 'Auto Continue is not running.',
  'autocontinue-not-paused': 'Auto Continue is not paused.',
  'autocontinue-not-connected': 'The agent is not connected to its conversation tab.',
  'autocontinue-active': 'Stop Auto Continue before changing the prompt or the maximum cycles.',
  'autocontinue-prompt-empty': 'The continuation prompt cannot be empty.',
  'autocontinue-prompt-too-long': 'The continuation prompt exceeds 4000 characters.',
  'official-api-not-configured': 'The official API adapter is an interface only. It is not configured and incurs no cost.',
};
