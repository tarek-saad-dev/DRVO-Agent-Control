// Command Engine — one-shot, single submission per command. No retries, no loops.
import { ERRORS, checkSubmissionPolicy, isLiveTarget, classifyUrl, pagePathForUrl } from './policy.js';
import { resolveBinding, connectionFromCode } from './binding.js';
import { getAgent, updateAgent, replaceConversation } from './registry.js';
import { getSettings, setInflight } from './store.js';
import { log } from './logger.js';
import { pageAgent, selectorsForTarget } from '../adapters/page-agent.js';
import { AdapterError } from '../adapters/browser-adapter.js';


let recorder = null;
/** Register a recorder for completed sends / rollovers (local storage sync). Errors never affect sending. */
export function setRecorder(fn) { recorder = typeof fn === 'function' ? fn : null; }
function record(evt) { if (recorder) Promise.resolve().then(() => recorder(evt)).catch(() => {}); }

const active = new Map(); // agentId -> { phase, abort, conversationUrl, onAbort }

async function publishRuntime() {
  const runtime = {};
  for (const [id, r] of active) runtime[id] = { phase: r.phase, until: r.until || null };
  await chrome.storage.session.set({ runtime });
}

function setPhase(id, phase, extra = {}) {
  const r = active.get(id);
  if (!r) return;
  Object.assign(r, { phase }, extra);
  return publishRuntime();
}

class Halt extends Error { constructor(code, detail) { super(code); this.code = code; this.detail = detail; } }

function abortableSleep(r, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    r.onAbort = () => { clearTimeout(t); resolve(); };
  });
}

/** True while any submission is being prepared or performed (used to defer self-updates). */
export function anyBusy() { return active.size > 0; }

/** True while a submission for this agent is being prepared or performed. */
export function isBusy(agentId) { return active.has(agentId); }

export function stop(agentId) {
  const r = active.get(agentId);
  if (!r) return { stopped: false, reason: 'idle' };
  if (r.phase === 'submitting') return { stopped: false, reason: 'already-submitting' };
  r.abort = true;
  r.onAbort?.();
  return { stopped: true };
}

let ready = Promise.resolve();
/** Must be called once at service-worker start; every submit waits for it (no race with recovery). */
export function startRecovery() {
  ready = recoverInterrupted().catch(() => {});
  return ready;
}

export async function submit(agentId, command, opts = {}, adapter) {
  const at = Date.now();
  const r = await submitOnce(agentId, command, opts, adapter);
  if (r.status !== 'rejected') record({ kind: 'prompt', agentId, command, result: r, at });
  return r;
}

async function submitOnce(agentId, command, { liveConfirmed = false, preparedMission = false, singleLineMission = false, relayPaste = false, relayAttemptId = null } = {}, adapter) {
  await ready;
  const snapshot = await getAgent(agentId);
  if (!snapshot) return result('failed', 'agent-not-found');

  // Duplicate / concurrency guard (same agent OR same conversation). Check-and-set is synchronous.
  for (const [id, x] of active) {
    if (id === agentId || x.conversationUrl === snapshot.conversationUrl) {
      await log('command.rejected', ERRORS.busy, { agentId, level: 'warn' });
      return result('rejected', 'busy');
    }
  }
  const r = { phase: 'validating', abort: false, conversationUrl: snapshot.conversationUrl };
  active.set(agentId, r);
  await publishRuntime();
  let clicked = false;

  try {
    // Re-read under the lock so policy sees the latest review flag / live timestamp.
    const agent = await getAgent(agentId);
    if (!agent) throw new Halt('agent-not-found');
    const settings = await getSettings();
    const policyErr = checkSubmissionPolicy({ agent, command, settings, liveConfirmed, preparedMission, now: Date.now() });
    if (policyErr) throw new Halt(policyErr);
    await log('command.prepared', `Command prepared (${command.length} chars)`, { agentId });

    const tab = await bind(agent, adapter);
    if (!(await adapter.hasPermission(tab.url))) throw new Halt('permission-denied');
    if (r.abort) throw new Halt('stopped');

    await setPhase(agentId, 'preflight');
    const probe = await adapter.runInTab(tab.id, pageAgent, ['probe', { expectedPath: pagePathForUrl(agent.conversationUrl), selectors: selectorsForTarget(agent.targetId) }]);
    if (probe.status !== 'ok') throw new Halt(probe.code, probe.evidence);
    await log('tab.validated', `TAB_READY · COMPOSER_READY · Conversation ${agent.conversationId} validated in tab ${tab.id}`, { agentId, data: probe.evidence });

    // Armed window: operator can still Stop.
    await setPhase(agentId, 'armed', { until: Date.now() + settings.armDelayMs });
    await abortableSleep(r, settings.armDelayMs);
    if (r.abort) throw new Halt('stopped');

    const tab2 = await bind(agent, adapter, true); // re-validate after the delay
    if (tab2.id !== tab.id) throw new Halt('url-changed');
    if (isLiveTarget(agent.targetId) && !(await getSettings()).liveEnabled) throw new Halt('live-disabled');
    if (r.abort) throw new Halt('stopped');

    // Persist everything BEFORE the point of no return, then check Stop and enter
    // 'submitting' in one synchronous step immediately before injecting the submit script.
    await setInflight(agentId, { at: Date.now(), conversationUrl: agent.conversationUrl });
    if (isLiveTarget(agent.targetId)) await updateAgent(agentId, { lastLiveSubmitAt: Date.now() });
    if (r.abort) throw new Halt('stopped');
    r.phase = 'submitting';
    r.until = null;
    publishRuntime();

    const out = await adapter.runInTab(tab.id, pageAgent, ['submit', {
      expectedPath: pagePathForUrl(agent.conversationUrl),
      command,
      preparedMission,
      singleLineMission: preparedMission === true && singleLineMission === true,
      relayPaste: preparedMission === true && relayPaste === true && singleLineMission !== true,
      selectors: selectorsForTarget(agent.targetId),
      verifyTimeoutMs: isLiveTarget(agent.targetId) ? Math.max(20_000, Math.min(25_000, settings.verifyTimeoutMs)) : settings.verifyTimeoutMs,
    }]);
    clicked = !!out.clicked;
    if (clicked) await log('submission.attempted', 'INPUT_INSERTED · SEND_ATTEMPTED · Send clicked once', { agentId });

    if (out.status === 'verified') {
      await updateAgent(agentId, { connection: 'connected', lastAction: { type: 'submitted', at: Date.now(), detail: 'verified' } });
      await log('submission.verified', `SUBMISSION_VERIFIED · Submission verified via ${(out.evidence.insertMethods || []).join('→') || 'n/a'} (user turns ${out.evidence.userTurnsBefore}→${out.evidence.userTurnsAfter}, input cleared)`, { agentId, data: relayPaste && relayAttemptId ? {...out.evidence,relayAttemptId} : out.evidence });
      return result('verified', null, out.evidence);
    }
    if (out.status === 'unverified') throw new Halt('unknown-outcome', out.evidence);
    throw new Halt(out.code || 'script-error', out.evidence);
  } catch (e) {
    const code = e instanceof Halt || e instanceof AdapterError ? e.code : 'script-error';
    const detail = e instanceof Halt ? e.detail : String(e?.message || e);
    // Anything after the click that is not verified is an unknown outcome.
    const finalCode = clicked && code !== 'unknown-outcome' ? 'unknown-outcome' : code;
    if (r.phase === 'submitting' && !(e instanceof Halt)) {
      // The submit script threw or the tab vanished mid-script: we cannot know if the click happened.
      return await unknown(agentId, code === 'tab-closed' ? 'Tab closed during submission.' : 'Submit script was interrupted.', detail);
    }
    if (finalCode === 'unknown-outcome') return await unknown(agentId, ERRORS['unknown-outcome'], detail);
    if (finalCode === 'stopped') {
      await log('operation.stopped', ERRORS.stopped, { agentId, level: 'warn' });
      await updateAgent(agentId, { lastAction: { type: 'stopped', at: Date.now() } });
      return result('stopped', 'stopped');
    }
    const state = detail?.state || {
      'tab-loading': 'TAB_LOADING', 'tab-discarded': 'TAB_DISCARDED',
      'url-changed': 'CONVERSATION_MISMATCH', 'needs-review': 'REVIEW_REQUIRED',
    }[finalCode];
    const mismatchLengths = finalCode === 'insert-mismatch' && Number.isInteger(detail?.expectedLength) && Number.isInteger(detail?.observedLength)
      ? `Expected ${detail.expectedLength} chars, observed ${detail.observedLength} chars (normalized)` : null;
    await log('submission.failed', [state, ERRORS[finalCode] || finalCode, mismatchLengths].filter(Boolean).join(' · '), { agentId, level: 'error', data: detail });
    await updateAgent(agentId, { lastAction: { type: 'failed', at: Date.now(), detail: finalCode } });
    return result('failed', finalCode, detail);
  } finally {
    active.delete(agentId);
    await setInflight(agentId, null);
    await publishRuntime();
  }
}

/**
 * Conversation rollover (v0.2.9, Auto Continue only). The bound conversation shows ChatGPT's
 * maximum-length notice: copy its last `maxReplies` assistant replies, press "Start new chat"
 * once, send `buildText(replies)` there once, and bind the same agent to the new conversation.
 * Same guards as submit(): one operation per agent, live toggle, 30 s interval, in-flight marker,
 * never retried; anything uncertain after the send click becomes a review.
 */
export async function rollover(agentId, { buildText, maxReplies = 5, settleTimeoutMs = 20_000, carriedDraft = '' } = {}, adapter) {
  await ready;
  const snapshot = await getAgent(agentId);
  if (!snapshot) return result('failed', 'agent-not-found');
  if (snapshot.targetId !== 'mock') return result('failed', 'rollover-manual-required');
  for (const [id, x] of active) {
    if (id === agentId || x.conversationUrl === snapshot.conversationUrl) return result('rejected', 'busy');
  }
  const r = { phase: 'validating', abort: false, conversationUrl: snapshot.conversationUrl };
  active.set(agentId, r);
  await publishRuntime();
  let clicked = false;
  try {
    const agent = await getAgent(agentId);
    if (!agent) throw new Halt('agent-not-found');
    if (agent.review) throw new Halt('needs-review');
    if (agent.targetId !== 'mock') throw new Halt('rollover-manual-required');
    const tab = await bind(agent, adapter);
    if (!(await adapter.hasPermission(tab.url))) throw new Halt('permission-denied');
    const oldPath = new URL(agent.conversationUrl).pathname;

    await setPhase(agentId, 'preflight');
    const got = await adapter.runInTab(tab.id, pageAgent, ['rollover-collect', { expectedPath: oldPath, selectors: selectorsForTarget(agent.targetId), maxReplies }]);
    if (got.status !== 'ok') throw new Halt(got.code || 'script-error', got);
    record({ kind: 'replies', agentId, conversationId: agent.conversationId, conversationUrl: agent.conversationUrl, replies: got.replies, at: Date.now() });
    await log('rollover.collected', `Conversation is full. Copied the last ${got.replies.length} replies and pressed "Start new chat".`, { agentId });
    if (r.abort) throw new Halt('stopped');

    // Let the tab settle if "Start new chat" triggered a full page load.
    for (const until = Date.now() + settleTimeoutMs; Date.now() < until;) {
      const t = await adapter.getTab(tab.id);
      if (!t) throw new Halt('tab-closed');
      if (t.status !== 'loading') break;
      await new Promise((res) => setTimeout(res, 300));
    }
    const command = buildText(got.replies, agent);
    await setInflight(agentId, { at: Date.now(), conversationUrl: agent.conversationUrl, rollover: true });
    if (r.abort) throw new Halt('stopped');
    r.phase = 'submitting';
    publishRuntime();
    const out = await adapter.runInTab(tab.id, pageAgent, ['rollover-send', {
      oldPath, command, carriedDraft, selectors: selectorsForTarget(agent.targetId), pageTimeoutMs: settleTimeoutMs, verifyTimeoutMs: 30_000,
    }]);
    clicked = !!out.clicked;
    if (clicked) await log('submission.attempted', 'INPUT_INSERTED · SEND_ATTEMPTED · Send clicked once (new chat)', { agentId });
    if (out.status === 'verified' && out.evidence?.newPath) {
      const t = await adapter.getTab(tab.id);
      const url = new URL(out.evidence.newPath, t?.url || agent.conversationUrl).href;
      const moved = await replaceConversation(agentId, { url, tabId: tab.id, reason: 'conversation-limit' });
      await updateAgent(agentId, { lastAction: { type: 'submitted', at: Date.now(), detail: 'rollover' } });
      record({ kind: 'rollover-sent', agentId, conversationId: moved.conversationId, conversationUrl: moved.conversationUrl, oldConversationId: agent.conversationId, command, prompt: carriedDraft, at: Date.now() });
      await log('rollover.completed', `New conversation started with the last ${got.replies.length} replies: ${moved.conversationUrl}`, { agentId, audit: true });
      return { ...result('verified', null, out.evidence), conversationUrl: moved.conversationUrl, conversationId: moved.conversationId, tabId: tab.id };
    }
    if (out.status === 'unverified' || clicked) throw new Halt('unknown-outcome', out.evidence);
    throw new Halt(out.code || 'script-error', out.evidence);
  } catch (e) {
    const code = e instanceof Halt || e instanceof AdapterError ? e.code : 'script-error';
    const detail = e instanceof Halt ? e.detail : String(e?.message || e);
    if (clicked || (r.phase === 'submitting' && !(e instanceof Halt))) {
      return await unknown(agentId, 'The first message of the new chat could not be verified.', detail);
    }
    await log('rollover.failed', `New chat was not started: ${ERRORS[code] || code}`, { agentId, level: 'error', data: detail });
    return result('failed', code, detail);
  } finally {
    active.delete(agentId);
    await setInflight(agentId, null);
    await publishRuntime();
  }
}

async function bind(agent, adapter, quiet = false) {
  const b = await resolveBinding(agent, adapter);
  if (!b.ok) {
    await updateAgent(agent.id, { connection: connectionFromCode(b.code) });
    throw new Halt(b.code);
  }
  if (b.canonicalUrl && b.canonicalUrl !== agent.conversationUrl) {
    // Same conversation id, new path (moved into / renamed ChatGPT Project): follow it.
    const c = classifyUrl(b.canonicalUrl);
    await updateAgent(agent.id, { conversationUrl: c.canonicalUrl });
    await log('binding.url-updated', `Conversation ${agent.conversationId} is now at ${c.canonicalUrl}`, { agentId: agent.id });
    agent.conversationUrl = c.canonicalUrl;
  }
  if (b.restored || agent.tabId !== b.tab.id) {
    await updateAgent(agent.id, { tabId: b.tab.id, connection: 'connected' });
    agent.tabId = b.tab.id;
    if (!quiet) await log('binding.restored', `Binding restored to tab ${b.tab.id}`, { agentId: agent.id });
  } else if (agent.connection !== 'connected') {
    await updateAgent(agent.id, { connection: 'connected' });
  }
  return b.tab;
}

async function unknown(agentId, msg, detail) {
  const review = { reason: msg, at: Date.now() };
  await updateAgent(agentId, { review, lastAction: { type: 'unknown', at: Date.now() } });
  await log('submission.unknown', `SUBMISSION_UNKNOWN · REVIEW_REQUIRED · ${msg} Not resent.`, { agentId, level: 'error', data: detail });
  return result('unknown', 'unknown-outcome', detail);
}

function result(status, code, detail) {
  return { status, code, message: code ? ERRORS[code] || code : 'Submission verified.', detail };
}

/** Called when the service worker starts: an in-flight marker means we died mid-submission. */
export async function recoverInterrupted() {
  const { inflight = {} } = await chrome.storage.local.get('inflight');
  for (const agentId of Object.keys(inflight)) {
    await unknown(agentId, 'Controller restarted during a submission.', inflight[agentId]);
    await setInflight(agentId, null);
  }
  await chrome.storage.session.set({ runtime: {} });
}
