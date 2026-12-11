// Auto Continue — per-agent continuation after each verified execution cycle (v0.2.5).
//
// Reuses the existing pieces: readiness samples come from the readiness monitor (event-driven,
// no polling), submissions go through the existing command engine (one send, never retried).
// This module adds no browser engine, no timers other than short one-shot confirmations, and
// never reads conversation content.
//
// Modes, decided ONLY by the adapter capability `unattendedSubmission`:
//   'continue' — the adapter explicitly supports unattended submission (local mock pages AND
//                ChatGPT since v0.2.7): DRVO submits the continuation prompt itself, exactly once
//                per verified cycle, through the existing engine (live toggle + rate limit apply).
//   'prepare'  — everything else: DRVO stages the prompt and shows "Awaiting approval"; the
//                operator confirms and sends it with the existing controls.
//
// A cycle: a verified DRVO submission (or, in prepare mode, observed generation) → generation
// evidence (NOT_READY because a response is in progress) → READY that stays READY for settleMs.
// Start may send one initial ChatGPT prompt. Later sends require a verified response cycle.
//
// Conversation rollover (v0.2.9, 'continue' mode with deps.rollover): when the conversation shows
// its maximum-length notice, DRVO copies the last replies into a new chat ("Start new chat"), binds
// the agent to it and keeps going — at most AC_LIMITS.rolloversMax times per run.

export const AC_DEFAULTS = Object.freeze({ enabled: false, prompt: 'كمل تنفيذ', maxCycles: 5 });
export const AC_LIMITS = Object.freeze({ promptMax: 4000, cyclesMin: 1, cyclesMax: 50, rolloversMax: 3 });
export const AC_TIMING = Object.freeze({ unknownConfirmMs: 1500, evidenceTimeoutMs: 120_000 });

export const ROLLOVER_REPLIES = 5;
const ROLLOVER_MAX_CHARS = 8000; // long pastes may become attachments in ChatGPT; keep the handover plain text
/** First message of the replacement chat: the last replies (newest last), then the continuation prompt. */
export function rolloverText(replies, prompt, ctx = null) {
  const head = `المحادثة السابقة وصلت للحد الأقصى. دي آخر ${replies.length} ردود منها عشان تكمل من نفس النقطة بالظبط:`;
  // Stored memory from the local database (optional): last checkpoint, open tasks, recent decisions.
  const mem = [];
  const cut = (t, n) => String(t || '').slice(0, n);
  if (ctx?.checkpoint?.nextAction) mem.push(`آخر نقطة محفوظة: ${cut(ctx.checkpoint.nextAction, 400)}`);
  if (ctx?.summary?.summary) mem.push(`ملخص: ${cut(ctx.summary.summary, 600)}`);
  const tasks = (ctx?.openTasks || []).slice(0, 5).map((t) => `- ${cut(t.title, 100)} (${t.status})`);
  if (tasks.length) mem.push(`مهام مفتوحة:\n${tasks.join('\n')}`);
  const decisions = (ctx?.decisions || []).slice(-3).map((d) => `- ${cut(d.decision, 150)}`);
  if (decisions.length) mem.push(`قرارات:\n${decisions.join('\n')}`);
  const memText = mem.join('\n').slice(0, 1500);
  const budget = Math.max(400, Math.floor((ROLLOVER_MAX_CHARS - head.length - prompt.length - memText.length - 200) / Math.max(1, replies.length)));
  const parts = replies.map((t, i) => `--- الرد ${i + 1} من ${replies.length} ---\n${t.length > budget ? '…' + t.slice(-budget) : t}`);
  return [head, memText, ...parts, '---', prompt].filter(Boolean).join('\n\n');
}

// Readiness reasons that end a run immediately (fixed codes from the page agent / binding checks).
const FATAL_REASONS = {
  'usage-limit': 'usage-limit',
  'conversation-limit': 'conversation-limit',
  'signed-out': 'signed-out',
  'network-offline': 'network-offline',
  'needs-review': 'review-required',
  'draft-present': 'draft-present',
};
// Engine result codes after an automatic submission.
const SUBMIT_STOP = {
  'draft-present': 'draft-present',
  'needs-review': 'review-required',
  'live-disabled': 'live-disabled',
  'live-rate-limited': 'live-rate-limited',
};

export const STOP_TEXT = {
  operator: 'Stopped by you.',
  disabled: 'Auto Continue was turned off.',
  'cycle-limit': 'Maximum cycles reached.',
  unknown: 'Conversation state became Unknown.',
  'binding-changed': 'The agent binding changed.',
  'agent-removed': 'The agent was removed.',
  'uncertain-submission': 'A submission outcome is uncertain. It was not retried — check the conversation.',
  'draft-present': 'An unsent draft is in the conversation. Nothing was overwritten.',
  'usage-limit': 'A usage limit is shown in the conversation.',
  'conversation-limit': 'The conversation reached its maximum length.',
  'signed-out': 'ChatGPT appears signed out.',
  'network-offline': 'The browser is offline.',
  'review-required': 'Human review is required for this agent.',
  'submission-failed': 'The continuation could not be submitted.',
  'live-disabled': 'Live ChatGPT sends are disabled in Settings — enable them and press Start again.',
  'live-rate-limited': 'The 30-second live-send interval had not elapsed. Nothing was sent — press Start again shortly.',
  'cycle-not-observed': 'No response was observed after the submission; nothing more will be sent.',
  'browser-restart': 'The browser restarted. Runs never resume by themselves — press Start.',
  'extension-updated': 'The extension version changed. The old run was stopped — press Start for a new run.',
  'capability-changed': 'The adapter no longer permits this mode.',
  'rollover-failed': 'The conversation is full and a new chat could not be started — see the log.',
};

const clampCycles = (n) => {
  const v = Number(n);
  if (n === null || n === '' || !Number.isFinite(v)) return AC_DEFAULTS.maxCycles;
  return Math.min(AC_LIMITS.cyclesMax, Math.max(AC_LIMITS.cyclesMin, Math.trunc(v)));
};

export function normalizeConfig(cfg = {}) {
  const prompt = typeof cfg.prompt === 'string' && cfg.prompt.trim() ? cfg.prompt.slice(0, AC_LIMITS.promptMax) : AC_DEFAULTS.prompt;
  return { enabled: !!cfg.enabled, prompt, maxCycles: clampCycles(cfg.maxCycles ?? AC_DEFAULTS.maxCycles) };
}

/**
 * @param deps.getAgent(agentId)          registry record (tabId, conversationId, connection, review, targetId)
 * @param deps.modeFor(agent)             'continue' | 'prepare' (from adapter capabilities)
 * @param deps.submit(agentId, prompt)    existing engine; resolves { status, code }
 * @param deps.resample(agentId)          fresh readiness sample { status, reason }
 * @param deps.store                      { loadConfig, saveConfig, loadRuns, saveRuns, loadMarker, saveMarker }
 * @param deps.log(event, msg, {agentId, level})
 * @param deps.notify(runsByAgent)        operator notification hook (badge), called after every change
 * @param deps.settleMs(agent)            how long READY must hold before a cycle counts as finished
 */
export function createAutoContinue(deps) {
  const {
    getAgent, modeFor, submit, resample, store, sendGate = async () => ({}), log = async () => {}, notify = () => {},
    rollover = null, // (agentId, prompt) => { status, conversationUrl, conversationId, tabId }
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, settleMs = () => 2500,
    timing = AC_TIMING, runtimeVersion = 'dev',
  } = deps;
  let config = {};   // agentId -> { enabled, prompt, maxCycles }
  let runs = {};     // agentId -> run
  const timers = new Map(); // `${agentId}:${kind}` -> handle
  const queues = new Map(); // agentId -> promise chain (events for one agent are serialized)
  let loaded = null;

  const ACTIVE = new Set(['running', 'paused']);
  const isActive = (r) => !!r && ACTIVE.has(r.status);

  function serial(agentId, fn) {
    const prev = queues.get(agentId) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(agentId, next.catch(() => {}));
    return next;
  }

  function clearTimers(agentId) {
    for (const [k, h] of timers) if (k.startsWith(`${agentId}:`)) { clearTimer(h); timers.delete(k); }
  }
  function schedule(agentId, kind, ms, fn) {
    const key = `${agentId}:${kind}`;
    if (timers.has(key)) clearTimer(timers.get(key));
    timers.set(key, setTimer(() => { timers.delete(key); serial(agentId, fn); }, ms));
  }
  function cancel(agentId, kind) {
    const key = `${agentId}:${kind}`;
    if (timers.has(key)) { clearTimer(timers.get(key)); timers.delete(key); }
  }

  async function persist() {
    await store.saveRuns(runs);
    await store.saveMarker(Object.keys(runs).filter((id) => isActive(runs[id])));
    notify(runs);
  }

  function logDraft(run, state) {
    const { textbox = null, cleanedTextLength = null, attachmentCount = null, reason = null,
      detector = null, stoppedBy = null } = run.draftDiagnostic || {};
    const data = { textbox, cleanedTextLength, attachmentCount, reason, detector, stoppedBy, state, runId: run.runId };
    return log('autocontinue.draft-diagnostic',
      `Draft ${state}: textbox=${textbox ?? 'unavailable'}; text length=${cleanedTextLength ?? 'unavailable'}; attachments=${attachmentCount ?? 'unavailable'}; reason=${reason ?? 'unavailable'}; detector=${detector ?? 'unavailable'}; stopped by=${stoppedBy ?? 'unavailable'}`,
      { agentId: run.agentId, level: 'warn', data });
  }

  async function init() {
    config = Object.fromEntries(Object.entries((await store.loadConfig()) || {}).map(([id, c]) => [id, normalizeConfig(c)]));
    runs = (await store.loadRuns()) || {};
    const marker = (await store.loadMarker()) || [];
    // Session storage survives service-worker restarts but not browser restarts: an active marker
    // without a session run means the browser restarted. Such runs are never resumed.
    for (const agentId of marker) {
      if (!runs[agentId]) {
        runs[agentId] = { agentId, status: 'stopped', stopReason: 'browser-restart', cycles: 0, maxCycles: config[agentId]?.maxCycles ?? AC_DEFAULTS.maxCycles, updatedAt: now() };
        await log('autocontinue.stopped', STOP_TEXT['browser-restart'], { agentId, level: 'warn' });
      }
    }
    for (const r of Object.values(runs)) {
      if (r.status === 'stopped' && r.stopReason === 'draft-present' && !r.draftRestoreLogged) {
        await logDraft(r, 'restored');
        r.draftRestoreLogged = true;
      }
      if (!isActive(r)) continue;
      if (r.phase === 'submitting' || r.phase === 'rolling-over') {
        // The worker stopped while a continuation was being submitted: outcome unknown, never retried.
        Object.assign(r, { status: 'stopped', stopReason: 'uncertain-submission', phase: null, staged: null, updatedAt: now() });
        await log('autocontinue.stopped', STOP_TEXT['uncertain-submission'], { agentId: r.agentId, level: 'error' });
      } else if (r.runtimeVersion !== runtimeVersion) {
        // Never carry a staged approval or an active run into an upgrade/rollback.
        // Retain the configuration and history; only a fresh Start creates a new run.
        Object.assign(r, { status: 'stopped', stopReason: 'extension-updated', phase: null, staged: null, updatedAt: now() });
        await log('autocontinue.stopped', STOP_TEXT['extension-updated'], { agentId: r.agentId, level: 'warn' });
      } else if (r.status !== 'running') {
        continue;
      } else if (r.phase === 'settling') {
        r.phase = 'in-cycle'; // the settle timer was lost: re-confirm from a fresh sample
        Promise.resolve().then(() => serial(r.agentId, () => refreshFromSample(r.agentId)));
      } else if (r.phase === 'waiting-send') {
        Promise.resolve().then(() => serial(r.agentId, () => refreshFromSample(r.agentId)));
      }
    }
    await persist();
  }
  const ready = () => (loaded ||= init());

  // ---------- operator controls ----------
  async function setConfig(agentId, patch = {}) {
    await ready();
    if (patch.enabled === false && isActive(runs[agentId])) await stopRun(agentId, 'disabled'); // immediate
    return serial(agentId, async () => {
      const prev = config[agentId] || normalizeConfig(AC_DEFAULTS);
      const r = runs[agentId];
      if (isActive(r) && (('prompt' in patch && patch.prompt !== prev.prompt) || ('maxCycles' in patch && clampCycles(patch.maxCycles) !== prev.maxCycles))) {
        throw new Error('autocontinue-active');
      }
      if ('prompt' in patch && (typeof patch.prompt !== 'string' || !patch.prompt.trim())) throw new Error('autocontinue-prompt-empty');
      if ('prompt' in patch && patch.prompt.length > AC_LIMITS.promptMax) throw new Error('autocontinue-prompt-too-long');
      const next = normalizeConfig({ ...prev, ...patch });
      config[agentId] = next;
      await store.saveConfig(config);
      if (!next.enabled && isActive(r)) await stopRun(agentId, 'disabled');
      else if (!next.enabled && prev.enabled) await log('autocontinue.disabled', 'Auto Continue turned off', { agentId });
      if (next.enabled && !prev.enabled) await log('autocontinue.enabled', `Auto Continue enabled (max ${next.maxCycles} cycles)`, { agentId });
      return next;
    });
  }

  async function start(agentId) {
    await ready();
    return serial(agentId, async () => {
      const cfg = config[agentId];
      if (!cfg?.enabled) throw new Error('autocontinue-disabled');
      if (isActive(runs[agentId])) throw new Error('autocontinue-already-running');
      const agent = await getAgent(agentId);
      if (!agent) throw new Error('agent-not-found');
      if (agent.review) throw new Error('needs-review');
      if (agent.connection !== 'connected') throw new Error('autocontinue-not-connected');
      const mode = modeFor(agent);
      runs[agentId] = {
        agentId, runId: `${agentId}:${now()}`, status: 'running', mode, runtimeVersion,
        phase: mode === 'continue' && agent.targetId === 'chatgpt' ? 'waiting-send' : 'waiting-cycle',
        prompt: cfg.prompt, maxCycles: cfg.maxCycles, cycles: 0, continuations: 0,
        binding: { tabId: agent.tabId, conversationId: agent.conversationId, conversationUrl: agent.conversationUrl },
        cycleId: 0, generationSeen: false, staged: null, stopReason: null, startedAt: now(), updatedAt: now(),
      };
      await log('autocontinue.started', `${mode === 'continue' ? 'Auto Continue' : 'Auto Prepare'} started (max ${cfg.maxCycles} cycles).`, { agentId });
      await persist();
      // Check current readiness immediately so a conversation that is already READY
      // stages the initial prompt right away instead of waiting for a sample that may never come.
      Promise.resolve().then(() => serial(agentId, () => refreshFromSample(agentId)));
      return runs[agentId];
    });
  }

  // Pause and Stop take effect immediately (not queued behind an in-flight event): every handler
  // re-checks the run status after each await, so nothing further is prepared or sent.
  async function pause(agentId) {
    await ready();
    const r = runs[agentId];
    if (r?.status !== 'running') throw new Error('autocontinue-not-running');
    clearTimers(agentId);
    Object.assign(r, { status: 'paused', staged: null, updatedAt: now() });
    await log('autocontinue.paused', 'Auto Continue paused', { agentId });
    await persist();
    return r;
  }

  async function resume(agentId) {
    await ready();
    return serial(agentId, async () => {
      const r = runs[agentId];
      if (r?.status !== 'paused') throw new Error('autocontinue-not-paused');
      const agent = await getAgent(agentId);
      const bad = bindingProblem(r, agent);
      if (bad) { await stopRun(agentId, bad); return runs[agentId]; }
      // Only a prompt known to have never entered submission can be resumed.
      const pending = r.phase === 'waiting-send';
      Object.assign(r, { status: 'running', phase: pending ? 'waiting-send' : 'waiting-cycle', generationSeen: false, staged: null, updatedAt: now() });
      await log('autocontinue.resumed', pending ? 'Auto Continue resumed; checking readiness before sending' : 'Auto Continue resumed; waiting for the next verified cycle', { agentId });
      await persist();
      if (pending) Promise.resolve().then(() => serial(agentId, () => refreshFromSample(agentId)));
      return r;
    });
  }

  async function stop(agentId, reason = 'operator') {
    await ready();
    return stopRun(agentId, reason);
  }

  async function stopRun(agentId, reason, level = 'warn', draftDiagnostic = null) {
    const r = runs[agentId];
    clearTimers(agentId);
    if (!isActive(r)) return r || null;
    const done = reason === 'cycle-limit';
    Object.assign(r, { status: done ? 'completed' : 'stopped', stopReason: reason, phase: null, staged: null, updatedAt: now() });
    if (reason === 'draft-present') {
      r.draftDiagnostic = draftDiagnostic;
      await logDraft(r, 'new');
    }
    await log(done ? 'autocontinue.completed' : 'autocontinue.stopped', `${STOP_TEXT[reason] || reason} (${r.cycles}/${r.maxCycles} cycles)`, { agentId, level: done || reason === 'operator' || reason === 'disabled' ? 'info' : level });
    await persist();
    return r;
  }

  function bindingProblem(r, agent) {
    if (!agent) return 'agent-removed';
    if (agent.review) return 'review-required';
    if (agent.connection !== 'connected') return 'binding-changed';
    if (agent.conversationId !== r.binding.conversationId || agent.tabId !== r.binding.tabId) return 'binding-changed';
    if (modeFor(agent) !== r.mode) return 'capability-changed';
    return null;
  }

  // ---------- events ----------
  /** Registry changed (binding, review flag, removal). */
  async function onAgentChanged(agentId) {
    await ready();
    return serial(agentId, async () => {
      const r = runs[agentId];
      if (!isActive(r)) return;
      const bad = bindingProblem(r, await getAgent(agentId));
      if (bad) await stopRun(agentId, bad);
    });
  }

  /** Outcome of any engine submission for this agent (operator send or our own). */
  async function onSubmission(agentId, result, { command = '', source = 'operator' } = {}) {
    await ready();
    return serial(agentId, () => handleSubmission(agentId, result, { command, source }));
  }

  async function handleSubmission(agentId, result, { command, source }) {
    const r = runs[agentId];
    if (r?.status !== 'running') return;
    if (result?.status === 'unknown') return stopRun(agentId, 'uncertain-submission', 'error');
    if (result?.status !== 'verified') {
      if (source === 'auto' && result?.code === 'conversation-limit' && canRollover(r)) return startRollover(agentId, r);
      if (source === 'auto') return stopRun(agentId, SUBMIT_STOP[result?.code] || FATAL_REASONS[result?.code] || 'submission-failed', 'error',
        result?.code === 'draft-present' ? { ...result.detail?.draft, stoppedBy: 'handleSubmission → stopRun' } : null);
      return; // an operator send that sent nothing does not change the run
    }
    // A verified submission starts a new cycle.
    const isContinuation = command.trim() === r.prompt.trim();
    if (isContinuation && (source === 'auto' ? r.cycles > 0 : r.phase === 'awaiting-approval')) r.continuations += 1;
    cancel(agentId, 'settle'); cancel(agentId, 'evidence'); cancel(agentId, 'unknown');
    Object.assign(r, { phase: 'in-cycle', cycleId: r.cycleId + 1, cycleSource: 'verified', generationSeen: false, staged: null, cycleStartedAt: now(), updatedAt: now() });
    await log('autocontinue.cycle-started', `Cycle ${r.cycles + 1}/${r.maxCycles} started by a verified ${source === 'auto' ? 'automatic' : 'operator'} submission`, { agentId });
    await persist();
    // Generation may already have started while the engine was busy: confirm from a fresh sample.
    Promise.resolve().then(() => serial(agentId, () => refreshFromSample(agentId)));
  }

  async function refreshFromSample(agentId) {
    if (runs[agentId]?.status !== 'running') return;
    const s = await resample(agentId);
    return handleSample(agentId, s || { status: 'UNKNOWN', reason: 'no-sample' });
  }

  /** Every readiness sample from the monitor. */
  async function onSample(agentId, sample) {
    await ready();
    return serial(agentId, () => handleSample(agentId, sample));
  }

  async function onLiveSettingsChanged() {
    await ready();
    await Promise.all(Object.values(runs)
      .filter((r) => r.status === 'running' && r.phase === 'waiting-send')
      .map((r) => serial(r.agentId, () => refreshFromSample(r.agentId))));
  }

  async function handleSample(agentId, { status, reason = null, draft } = {}) {
    const r = runs[agentId];
    if (r?.status !== 'running') return;
    r.lastReadiness = { status, reason, at: now() };

    if (status === 'UNKNOWN') {
      // Freeze at once (nothing is prepared or sent while Unknown); stop when a fresh sample confirms it.
      if (!timers.has(`${agentId}:unknown`)) {
        cancel(agentId, 'settle');
        if (r.phase === 'settling') r.phase = 'in-cycle';
        schedule(agentId, 'unknown', timing.unknownConfirmMs, async () => {
          if (runs[agentId]?.status !== 'running') return;
          const again = await resample(agentId);
          if (!again || again.status === 'UNKNOWN') return stopRun(agentId, 'unknown');
          return handleSample(agentId, again);
        });
      }
      return;
    }
    cancel(agentId, 'unknown');
    if (reason === 'conversation-limit' && canRollover(r)) return startRollover(agentId, r);
    if (FATAL_REASONS[reason]) return stopRun(agentId, FATAL_REASONS[reason], 'warn',
      reason === 'draft-present' ? { ...draft, stoppedBy: 'handleSample → stopRun' } : null);

    if (status === 'NOT_READY') {
      if (reason !== 'response-in-progress') {
        if (r.phase === 'settling') { cancel(agentId, 'settle'); r.phase = 'in-cycle'; }
        return;
      }
      // Generation evidence.
      cancel(agentId, 'evidence');
      if (r.phase === 'in-cycle' || r.phase === 'settling') {
        cancel(agentId, 'settle');
        if (!r.generationSeen) await log('autocontinue.response-observed', `Cycle ${r.cycles + 1}: response in progress (Not Ready)`, { agentId });
        Object.assign(r, { phase: 'in-cycle', generationSeen: true, updatedAt: now() });
        return persist();
      }
      if (r.mode === 'prepare' && (r.phase === 'waiting-cycle' || r.phase === 'awaiting-approval')) {
        // Prepare mode only: a response the operator started directly in ChatGPT is an observed cycle.
        // (It can only ever lead to a staged prompt that still needs approval.)
        Object.assign(r, { phase: 'in-cycle', cycleId: r.cycleId + 1, cycleSource: 'observed', generationSeen: true, staged: null, cycleStartedAt: now(), updatedAt: now() });
        await log('autocontinue.cycle-started', `Cycle ${r.cycles + 1}/${r.maxCycles} observed (response in progress)`, { agentId });
        return persist();
      }
      return;
    }

    // READY
    if (r.phase === 'waiting-send') return sendPending(agentId, r);
    if (r.phase === 'waiting-cycle' && r.cycles === 0 && r.mode !== 'continue') {
      // First cycle on an already-READY conversation (prepare mode): stage the prompt for approval
      // so the operator can send the initial instruction without waiting for a cycle that never starts.
      Object.assign(r, { phase: 'awaiting-approval', staged: { prompt: r.prompt, cycleId: r.cycleId, at: now() }, updatedAt: now() });
      await log('autocontinue.awaiting-approval', `Conversation is Ready. Initial prompt prepared for approval — nothing was sent.`, { agentId });
      return persist();
    }
    if (r.phase !== 'in-cycle') return; // remaining READY never triggers anything
    const agent = await getAgent(agentId);
    if (!r.generationSeen) {
      // READY without generation evidence after a submission may be a false-ready gap: wait.
      if (!timers.has(`${agentId}:evidence`)) {
        const cycleId = r.cycleId;
        schedule(agentId, 'evidence', timing.evidenceTimeoutMs, async () => {
          const cur = runs[agentId];
          if (cur?.status === 'running' && cur.cycleId === cycleId && !cur.generationSeen) return stopRun(agentId, 'cycle-not-observed');
        });
      }
      return;
    }
    const cycleId = r.cycleId;
    r.phase = 'settling';
    r.updatedAt = now();
    await persist();
    schedule(agentId, 'settle', settleMs(agent), async () => {
      const cur = runs[agentId];
      if (cur?.status !== 'running' || cur.phase !== 'settling' || cur.cycleId !== cycleId) return;
      const again = await resample(agentId);
      if (runs[agentId]?.status !== 'running' || cur.phase !== 'settling' || cur.cycleId !== cycleId) return;
      if (again?.status === 'READY' && !FATAL_REASONS[again.reason]) return completeCycle(agentId, cycleId);
      return handleSample(agentId, again || { status: 'UNKNOWN', reason: 'no-sample' });
    });
  }

  async function completeCycle(agentId, cycleId) {
    const r = runs[agentId];
    if (r?.status !== 'running' || r.cycleId !== cycleId || r.phase !== 'settling') return;
    r.cycles += 1;
    await log('autocontinue.cycle-completed', `Cycle ${r.cycles}/${r.maxCycles} completed (verified Not Ready → Ready)`, { agentId });
    if (runs[agentId] !== r || r.status !== 'running') return;
    if (r.cycles >= r.maxCycles) return stopRun(agentId, 'cycle-limit');
    const agent = await getAgent(agentId);
    if (runs[agentId] !== r || r.status !== 'running') return;
    const bad = bindingProblem(r, agent);
    if (bad) return stopRun(agentId, bad);

    if (r.mode !== 'continue') {
      Object.assign(r, { phase: 'awaiting-approval', staged: { prompt: r.prompt, cycleId, at: now() }, updatedAt: now() });
      await log('autocontinue.awaiting-approval', `Continuation prompt prepared for cycle ${r.cycles + 1}/${r.maxCycles}. Awaiting your approval — nothing was sent.`, { agentId });
      return persist();
    }

    Object.assign(r, { phase: 'waiting-send', waitReason: null, updatedAt: now() });
    await persist();
    return sendPending(agentId, r);
  }

  async function sendPending(agentId, r) {
    const pending = () => runs[agentId] === r && r.status === 'running' && r.phase === 'waiting-send';
    if (!pending()) return;
    const agent = await getAgent(agentId);
    if (!pending()) return;
    const bad = bindingProblem(r, agent);
    if (bad) return stopRun(agentId, bad);
    const gate = await sendGate(agent);
    if (!pending()) return;
    if (gate.reason) {
      if (!gate.waitMs) cancel(agentId, 'send-gate');
      if (gate.waitMs && !timers.has(`${agentId}:send-gate`)) {
        schedule(agentId, 'send-gate', gate.waitMs, () => refreshFromSample(agentId));
      }
      if (r.waitReason !== gate.reason) {
        r.waitReason = gate.reason;
        await persist();
      }
      return;
    }

    cancel(agentId, 'send-gate');
    // Persist the in-flight phase before invoking the existing single-send engine.
    Object.assign(r, { phase: 'submitting', waitReason: null, updatedAt: now() });
    await persist();
    await log('autocontinue.submitting', `Submitting the prompt for cycle ${r.cycles + 1}/${r.maxCycles}`, { agentId });
    if (r.status !== 'running') return; // paused or stopped meanwhile: nothing is sent
    let result;
    try { result = await submit(agentId, r.prompt); } catch (e) { result = { status: 'unknown', code: 'script-error', message: String(e?.message || e) }; }
    if (runs[agentId] !== r) return;
    if (r.status !== 'running') {
      // Stopped while the single send was in flight: record the outcome, do nothing else.
      if (result?.status === 'unknown') await log('autocontinue.stopped', STOP_TEXT['uncertain-submission'], { agentId, level: 'error' });
      return;
    }
    return handleSubmission(agentId, result, { command: r.prompt, source: 'auto' });
  }

  const canRollover = (r) => !!rollover && r.mode === 'continue' && (r.rollovers || 0) < AC_LIMITS.rolloversMax;

  async function startRollover(agentId, r) {
    for (const kind of ['settle', 'evidence', 'unknown', 'send-gate']) cancel(agentId, kind);
    r.rollovers = (r.rollovers || 0) + 1;
    Object.assign(r, { phase: 'rolling-over', waitReason: null, staged: null, updatedAt: now() });
    await log('autocontinue.rollover', `Conversation is full — starting a new chat with the last replies (${r.rollovers}/${AC_LIMITS.rolloversMax}).`, { agentId });
    await persist();
    if (r.status !== 'running') return;
    let res;
    try { res = await rollover(agentId, r.prompt); } catch (e) { res = { status: 'unknown', code: 'script-error', message: String(e?.message || e) }; }
    if (runs[agentId] !== r) return;
    if (r.status !== 'running') {
      if (res?.status === 'unknown') await log('autocontinue.stopped', STOP_TEXT['uncertain-submission'], { agentId, level: 'error' });
      return;
    }
    if (res?.status === 'verified') {
      // Same agent, new conversation: follow it, then the first message there starts the next cycle.
      r.binding = { tabId: res.tabId, conversationId: res.conversationId, conversationUrl: res.conversationUrl };
      return handleSubmission(agentId, res, { command: '', source: 'auto' });
    }
    if (res?.status === 'unknown') return stopRun(agentId, 'uncertain-submission', 'error');
    if (res?.code === 'draft-present') return stopRun(agentId, 'draft-present', 'error', { ...res.detail?.draft, stoppedBy: 'startRollover → stopRun' });
    return stopRun(agentId, 'rollover-failed', 'error');
  }

  async function snapshot() {
    await ready();
    return { config: structuredClone(config), runs: structuredClone(runs) };
  }

  return { ready, setConfig, start, pause, resume, stop, onSample, onSubmission, onAgentChanged, onLiveSettingsChanged, snapshot, _timers: timers };
}
