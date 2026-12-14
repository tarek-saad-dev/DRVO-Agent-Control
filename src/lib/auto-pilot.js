// Auto Pilot — bounded unattended mission loop for operator-mediated (ChatGPT) agents.
//
// This is NOT peer-to-peer chat relay. The orchestrator stays the single decision-maker:
//   1. A mission unit prepared for a ChatGPT agent ('awaiting-operator') is sent through the
//      SAME guarded engine path as an operator send (live toggle, 30 s interval, draft/binding/
//      review/in-flight guards, single verified click, unknown outcomes never retried).
//   2. When the agent's response cycle verifiably completes, the LAST assistant reply is
//      captured once (page-agent 'capture' mode), stored locally AND centrally
//      (chat.CapturedReplies via the sync outbox) with full text — never silently truncated —
//      linked to agent/conversation/project/root/unit and the instruction hash.
//   3. Mission units instruct the agent to answer with the drvo-supervision/1 JSON packet.
//      The captured reply is routed by its embedded unitId to orchestrator.operatorPacket(),
//      which validates identity against the exact pending unit before recording the result.
//   4. The orchestrator then decides the next step (review to the supervisor, rework to the
//      worker, next task) and prepares it; Auto Pilot sends that unit the same way. The
//      supervisor's own reply is captured and parsed the same way — the loop is closed by
//      the orchestrator, not by hop-counted chat forwarding.
//
// Bounds: per-agent step budget (autoPilot.maxSteps), global hourly send cap, dedupe by page
// turn identity, one capture per completed cycle, bounded retries only for safe pre-click
// refusals. Auto Pilot yields sends while an Auto Continue run is active and stops an agent
// on uncertain outcomes, packet rejection, review flags or mission holds (the orchestrator
// re-checks every gate before each send anyway). Event-driven only: readiness samples plus
// short one-shot settle/retry timers. No polling.

import { usesPlanPacket } from '../orchestrator/mission-plan.js';
import { supervisionPacketUnitId, repairPacketSyntax } from '../orchestrator/supervision-packet.js';
import { textHash } from '../orchestrator/work-model.js';
import { MISSION_PACKET_MAX } from './mission-limits.js';

export const AUTOPILOT_DEFAULTS = Object.freeze({ enabled: false, maxSteps: 30 });
export const AUTOPILOT_LIMITS = Object.freeze({
  replyMaxChars: MISSION_PACKET_MAX,   // capture safety bound; larger replies are stored truncated=1 and logged
  stepsMin: 1,
  stepsMax: 200,
  sendsPerHour: 60,         // global cap across all agents
  retriesMax: 3,
  previewChars: 240,
});

const clampSteps = (n) => {
  const v = Number(n);
  if (n === null || n === '' || !Number.isFinite(v)) return AUTOPILOT_DEFAULTS.maxSteps;
  return Math.min(AUTOPILOT_LIMITS.stepsMax, Math.max(AUTOPILOT_LIMITS.stepsMin, Math.trunc(v)));
};

export function normalizeConfig(cfg = {}) {
  return { enabled: !!cfg.enabled, maxSteps: clampSteps(cfg.maxSteps ?? AUTOPILOT_DEFAULTS.maxSteps) };
}

/** A unit whose reply must be a drvo-supervision/1 packet (same rule as operatorResult). */
export function isPacketUnit(u, tasks) {
  const root = u && tasks[u.rootId];
  return !!(root?.mission && (u.kind === 'work' || u.kind === 'review' || usesPlanPacket(u, root)));
}

/**
 * @param deps.getAgent(id) / deps.getAgents()
 * @param deps.getOrch()                 → orchestrator (state.tasks, operatorPacket, missionHold)
 * @param deps.isAcActive(agentId)       Auto Continue run active → yields sends
 * @param deps.isBusy(agentId)           engine in-flight guard
 * @param deps.resample(agentId)         fresh readiness sample { status, reason }
 * @param deps.capture(agentId)          → { text, turnKey, truncated } | null
 * @param deps.sendUnit(unitId)          guarded engine send for a prepared unit → { status, code }
 * @param deps.packetResult(unitId, raw) → orchestrator.operatorPacket (throws coded errors)
 * @param deps.storeReply(agentId, entry) local + central persistence
 * @param deps.log(event, msg, {agentId, level, data})
 * @param deps.store                     { loadConfig, saveConfig (local), loadState, saveState (session) }
 * @param deps.settleMs(agent)           READY-hold before a cycle counts as finished
 */
export function createAutoPilot(deps) {
  const {
    getAgent, getAgents, getOrch, isAcActive = async () => false, isBusy = () => false,
    resample, capture, sendUnit, packetResult, storeReply, readStoredReplies = async () => [], ensureReplyQueued = async () => {},
    log = async () => {}, store, settleMs = () => 2500,
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  } = deps;

  let config = {};  // agentId -> { enabled, maxSteps }
  let agents = {};  // agentId -> runtime state
  let sentLog = []; // timestamps of autopilot sends (hourly cap)
  const timers = new Map();
  const queues = new Map();
  const recoveryTried = new Map();
  let loaded = null;

  const st = (id) => (agents[id] ||= {
    generating: false, lastTurnKey: null, lastError: null,
    stepsUsed: 0, awaitingReply: null, probes: {}, retries: null, blocked: {},
    lastReplyAt: null, lastReplyPreview: null, lastPacket: null,
  });

  function serial(agentId, fn) {
    const prev = queues.get(agentId) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(agentId, next.catch((e) => log('autopilot.error', `Auto Pilot error: ${e?.message || e}`, { agentId, level: 'error' }).catch(() => {})));
    return next;
  }
  const schedule = (key, ms, fn) => {
    if (timers.has(key)) clearTimer(timers.get(key));
    timers.set(key, setTimer(() => { timers.delete(key); fn(); }, ms));
  };

  async function persist() {
    await store.saveState({ agents, sentLog: sentLog.filter((t) => now() - t < 60 * 60_000) });
  }

  async function orch() { return getOrch(); }
  const tasksOf = async () => (await orch()).state.tasks || {};
  const packetUnitsFor = (tasks, agentId, status) =>
    Object.values(tasks)
      .filter((u) => u.agentId === agentId && (!status || u.status === status) && isPacketUnit(u, tasks))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id)));

  async function init() {
    config = Object.fromEntries(Object.entries((await store.loadConfig()) || {}).map(([id, c]) => [id, normalizeConfig(c)]));
    const s = (await store.loadState()) || {};
    agents = s.agents || {};
    sentLog = Array.isArray(s.sentLog) ? s.sentLog : [];
    // Re-arm pending send retries that were interrupted by a worker restart.
    for (const [id, a] of Object.entries(agents)) {
      for (const [unitId, r] of Object.entries(a.retries || {})) {
        if (r.dueAt > now() && (r.count || 0) < AUTOPILOT_LIMITS.retriesMax) {
          schedule(`send:${id}:${unitId}`, Math.max(500, r.dueAt - now()), () => serial(id, () => attemptSend(id)));
        } else delete a.retries[unitId];
      }
      if (a.retries && !Object.keys(a.retries).length) a.retries = null;
    }
    await persist();
  }
  const ready = () => (loaded ||= init());

  // ---------- operator controls ----------
  async function setConfig(agentId, patch = {}) {
    await ready();
    return serial(agentId, async () => {
      const prev = config[agentId] || normalizeConfig(AUTOPILOT_DEFAULTS);
      const next = normalizeConfig({ ...prev, ...patch });
      config[agentId] = next;
      if (patch.resetSteps) st(agentId).stepsUsed = 0;
      if(next.enabled && !prev.enabled){const s=st(agentId);s.waitForReady=null;s.retries=null;s.exhausted=null;}
      await store.saveConfig(config);
      await log(next.enabled && !prev.enabled ? 'autopilot.enabled' : !next.enabled && prev.enabled ? 'autopilot.disabled' : 'autopilot.config',
        `Auto Pilot ${next.enabled ? `enabled (max ${next.maxSteps} steps)` : 'disabled'}`, { agentId });
      if (next.enabled) void kick();
      return next;
    });
  }

  /** Ask every enabled agent to advance: send its next prepared packet unit if allowed. */
  async function kick() {
    await ready();
    await Promise.all(Object.keys(config)
      .filter((id) => config[id]?.enabled)
      .map((id) => serial(id, async () => { await recoverStoredReply(id); await attemptSend(id); }).catch(() => {})));
  }

  // ---------- readiness-driven capture ----------
  async function onSample(agentId, { status, reason = null } = {}) {
    await ready();
    return serial(agentId, () => handleSample(agentId, status, reason));
  }

  async function handleSample(agentId, status, reason) {
    const cfg = config[agentId];
    const s = st(agentId);
    s.lastSample = { status, reason, at: now() };
    if (!cfg?.enabled) { s.generating = false; return persist(); }

    if (status === 'NOT_READY' && reason === 'response-in-progress') { s.generating = true; return persist(); }
    if (status === 'NOT_READY') { if (s.generating && reason !== 'submission-in-progress') s.generating = false; return persist(); }
    if (status !== 'READY') return persist();

    const wakeSend=!!s.waitForReady;
    s.waitForReady=null;
    if(wakeSend) schedule(`ready-send:${agentId}`, settleMs(await getAgent(agentId)), () => serial(agentId, () => attemptSend(agentId)));

    if (s.generating) {
      // READY after observed generation: confirm once after the settle window, then complete.
      s.generating = false;
      schedule(`settle:${agentId}`, settleMs(await getAgent(agentId)), () =>
        serial(agentId, async () => {
          const again = await resample(agentId);
          if (again?.status === 'READY') return completeCycle(agentId);
        }));
      return persist();
    }

    // Catch-up probe: a packet unit is awaiting a response but no generation was observed
    // (e.g., the reply finished while the worker was restarting, or the send happened before
    // Auto Pilot attached). Probe each unanswered unit exactly once per turn.
    const tasks = await tasksOf();
    const waiting = packetUnitsFor(tasks, agentId, 'awaiting-response');
    const unprobed = waiting.filter((u) => s.probes[u.id] !== s.lastTurnKey);
    if (unprobed.length) {
      schedule(`probe:${agentId}`, settleMs(await getAgent(agentId)), () =>
        serial(agentId, async () => {
          const again = await resample(agentId);
          if (again?.status === 'READY') return completeCycle(agentId);
        }));
    }
    return persist();
  }

  async function completeCycle(agentId) {
    const cfg = config[agentId];
    const s = st(agentId);
    if (!cfg?.enabled) return;
    const agent = await getAgent(agentId);
    if (!agent || agent.connection !== 'connected' || agent.review) return;

    const reply = await capture(agentId).catch(() => null);
    const text = typeof reply?.text === 'string' ? reply.text.trim() : '';
    if (!text) { s.lastError = 'capture-failed'; return persist(); }
    const turnKey = typeof reply?.turnKey === 'string' && reply.turnKey ? reply.turnKey : `text:${textHash(text)}`;
    if (turnKey === s.lastTurnKey) return persist(); // same turn already handled
    s.lastError = null;

    // Link the reply to the packet unit it answers (by the unitId embedded in the packet,
    // falling back to the agent's single awaiting-response unit).
    const tasks = await tasksOf();
    let unit = null;
    let packetUnitId = null;
    try { packetUnitId = supervisionPacketUnitId(text); } catch { /* not a packet (or invalid) */ }
    const waiting = packetUnitsFor(tasks, agentId, 'awaiting-response');
    if (packetUnitId && tasks[packetUnitId] && waiting.some((u) => u.id === packetUnitId)) unit = tasks[packetUnitId];
    else if (waiting.length === 1) unit = waiting[0];

    const entry = {
      id: `${agentId}:${now()}`, at: now(), agentId,
      conversationId: agent.conversationId || null,
      projectId: unit?.projectId || agent.projectId || null,
      rootId: unit?.rootId || null, unitId: unit?.id || null,
      turnKey, instructionHash: unit?.prepared ? textHash(unit.prepared) : (unit?.preparedHash || null),
      text: text.slice(0, AUTOPILOT_LIMITS.replyMaxChars),
      truncated: !!reply?.truncated || text.length > AUTOPILOT_LIMITS.replyMaxChars,
      packetStatus: null,
    };
    try { await storeReply(agentId, entry); } catch { s.lastError='reply-storage-failed'; return persist(); }
    s.lastTurnKey=turnKey;
    s.lastReplyAt=entry.at;
    if(unit) { s.probes[unit.id]=turnKey; recoveryTried.set(agentId, turnKey); }
    s.lastReplyPreview = entry.text.slice(0, AUTOPILOT_LIMITS.previewChars);

    if (!unit) {
      // Stored for the record; nothing for the orchestrator to consume (manual conversation,
      // non-packet unit, or no pending unit). The operator can still act on it.
      await persist();
      return;
    }

    return consumeStoredPacket(agentId, unit, entry);
  }

  // Revalidate a persisted last response, never resend its original instruction.
  // This also recovers old length rejections after a version upgrade or worker restart.
  async function recoverStoredReply(agentId) {
    const s=st(agentId), agent=await getAgent(agentId), o=await orch();
    if(!config[agentId]?.enabled || !agent?.conversationId || agent.connection!=='connected' || agent.review || isBusy(agentId) || await isAcActive(agentId) || ['paused','stopped'].includes(o.state.run)) return;
    const waiting=packetUnitsFor(o.state.tasks||{},agentId,'awaiting-response');
    if(waiting.length!==1 || o.missionHold?.(waiting[0].id)) return;
    const u=waiting[0], hash=u.prepared ? textHash(u.prepared) : u.preparedHash;
    if(!hash) return;
    const records=await readStoredReplies(agentId);
    const entry=[...records].reverse().find(r=>r.agentId===agentId && r.conversationId===agent.conversationId && r.projectId===u.projectId && r.rootId===u.rootId && r.unitId===u.id && r.instructionHash===hash);
    if(!entry?.turnKey || entry.truncated || recoveryTried.get(agentId)===entry.turnKey) return;
    try { await ensureReplyQueued(agentId,entry); } catch { s.lastError='reply-storage-failed'; return persist(); }
    recoveryTried.set(agentId,entry.turnKey);
    s.lastTurnKey=entry.turnKey; s.probes[u.id]=entry.turnKey; s.lastReplyAt=entry.at; s.lastReplyPreview=entry.text.slice(0,AUTOPILOT_LIMITS.previewChars);
    await consumeStoredPacket(agentId,u,entry);
  }

  async function consumeStoredPacket(agentId, unit, entry) {
    const s=st(agentId), text=entry.text;
    try {
      if (entry.truncated) throw new Error('packet-capture-truncated');
      const corrected=repairPacketSyntax(text);
      const status = await packetResult(unit.id, corrected || text);
      if(corrected) await log('autopilot.packet-syntax-repaired', 'Removed trailing JSON delimiters; original reply retained and full validation passed', { agentId, data: { unitId:unit.id } }).catch(()=>{});
      s.lastError = null;
      s.lastPacket = { unitId: unit.id, status, at: now() };
      s.awaitingReply = null;
      await log('autopilot.packet-accepted', `Captured reply accepted as the result for ${unit.id} (${unit.kind})`, { agentId, data: { unitId: unit.id, kind: unit.kind, chars: text.length } });
      // The orchestrator pumped: new units may be prepared for ANY autopilot agent.
      void kick();
    } catch (e) {
      const code = String(e?.message || e);
      s.lastError = code.startsWith('packet-') ? code : `packet-${code}`;
      s.awaitingReply = unit.id;
      await log('autopilot.packet-rejected', `Captured reply for ${unit.id} is not a valid supervision packet (${code}) — left for the operator`, { agentId, level: 'warn', data: { unitId: unit.id, code } });
    }
    return persist();
  }

  // ---------- guarded sends ----------
  async function attemptSend(agentId) {
    const cfg = config[agentId];
    const s = st(agentId);
    if (!cfg?.enabled) return;
    const agent = await getAgent(agentId);
    if (!agent || agent.connection !== 'connected' || agent.review) return;
    if (await isAcActive(agentId) || isBusy(agentId)) return;

    const tasks = await tasksOf();
    const o = await orch();
    if (['paused', 'stopped'].includes(o.state?.run)) { if(packetUnitsFor(tasks,agentId,'awaiting-operator').length || packetUnitsFor(tasks,agentId,'queued').length)s.lastError='orchestration-paused'; return persist(); }
    // Step budget resets naturally when the agent has no live packet units (mission idle).
    const live = packetUnitsFor(tasks, agentId).filter((u) => !['completed', 'failed', 'needs-review', 'cancelled'].includes(u.status));
    if (!live.length) s.stepsUsed = 0;
    if (s.stepsUsed >= cfg.maxSteps) { s.lastError = 'step-budget'; return persist(); }

    sentLog = sentLog.filter((t) => now() - t < 60 * 60_000);
    if (sentLog.length >= AUTOPILOT_LIMITS.sendsPerHour) { s.lastError = 'rate-cap'; return persist(); }

    const unit = packetUnitsFor(tasks, agentId, 'awaiting-operator').find((u) => !s.blocked[u.id]);
    // Keep a meaningful lastError (uncertain submission, budget, packet rejection) while live
    // units remain; only clear it when the agent is genuinely idle.
    if (!unit) { if (!live.length) s.lastError = null; return persist(); }
    // A retry is already scheduled for this unit — let the timer own it (no kick bypass).
    const pending = s.retries?.[unit.id];
    if (pending && pending.dueAt > now()) return persist();
    if (o.missionHold?.(unit.id)) return persist(); // paused/cancelled mission: orchestrator gate also enforces
    if(s.exhausted===unit.id || s.waitForReady===unit.id)return persist();
    const sample=await resample(agentId).catch(()=>null);
    if(sample?.status!=='READY'){
      s.lastError=sample?.reason||'not-ready';
      s.waitForReady=unit.id;
      return persist();
    }
    // The shared engine revalidates the exact binding, draft and policy again.
    if(!config[agentId]?.enabled || o.state.tasks[unit.id]!==unit ||
       unit.status!=='awaiting-operator' || ['paused','stopped'].includes(o.state.run) || o.missionHold?.(unit.id))return persist();
    const res = await sendUnit(unit.id).catch((e) => ({ status: 'failed', code: String(e?.message || e) }));
    if (res?.status === 'verified') {
      sentLog.push(now());
      s.stepsUsed += 1;
      s.awaitingReply = unit.id;
      s.lastError = null;
      s.retries = null;
      s.waitForReady=null;s.exhausted=null;
      await log('autopilot.sent', `Prepared instruction sent automatically (${unit.kind}, step ${s.stepsUsed}/${cfg.maxSteps})`, { agentId, data: { unitId: unit.id, kind: unit.kind } });
      // The send path re-samples readiness; the reply cycle will complete via onSample.
    } else if (res?.status === 'unknown') {
      s.lastError = 'uncertain-submission';
      s.awaitingReply = null;
      // The send may have landed: this unit must never be auto-sent again (duplicate risk).
      // It stays needs-review for the operator, exactly like a manual unknown outcome.
      s.blocked[unit.id] = true;
      await log('autopilot.uncertain', `Auto Pilot send for ${unit.id} has an uncertain outcome — not retried`, { agentId, level: 'error', data: { unitId: unit.id } });
    } else {
      // Safe pre-click refusal (rate limit, busy, draft…): bounded retry — except a paused
      // orchestration, which is an operator state, not a transient failure.
      if (res?.code === 'orchestration-paused' || res?.code === 'mission-paused-or-cancelled-before-submit') {
        s.lastError = res.code;
        return persist();
      }
      // An unsent draft (including a previous version's leftover draft) is
      // never adopted, overwritten or resent. Readiness recovery is event-driven.
      if(['draft-present','response-in-progress'].includes(res?.code)){
        s.lastError=res.code;s.waitForReady=unit.id;
        s.retries=null;
        return persist();
      }
      const retries = s.retries || {};
      const count = (retries[unit.id]?.count || 0) + 1;
      if (count <= AUTOPILOT_LIMITS.retriesMax) {
        const waitMs = res?.code === 'live-rate-limited' ? 35_000 : 10_000;
        retries[unit.id] = { count, dueAt: now() + waitMs };
        s.retries = retries;
        s.lastError = res?.code || 'send-failed';
        schedule(`send:${agentId}:${unit.id}`, waitMs, () => serial(agentId, () => attemptSend(agentId)));
        await log('autopilot.retry', `Auto Pilot send for ${unit.id} deferred (${res?.code || 'failed'}); retry ${count}/${AUTOPILOT_LIMITS.retriesMax}`, { agentId, level: 'warn' });
      } else {
        delete retries[unit.id];
        s.exhausted=unit.id;
        s.retries = Object.keys(retries).length ? retries : null;
        s.lastError = res?.code || 'send-failed';
        await log('autopilot.send-failed', `Auto Pilot send for ${unit.id} failed (${res?.code || 'unknown'}) after ${AUTOPILOT_LIMITS.retriesMax} retries`, { agentId, level: 'warn' });
      }
    }
    return persist();
  }

  async function snapshot() {
    await ready();
    const out = {};
    for (const [id, s] of Object.entries(agents)) {
      out[id] = {
        generating: !!s.generating, lastError: s.lastError, stepsUsed: s.stepsUsed,
        awaitingReply: s.awaitingReply, lastReplyAt: s.lastReplyAt,
        lastReplyPreview: s.lastReplyPreview || null, lastPacket: s.lastPacket || null,
      };
    }
    return { config: structuredClone(config), agents: out };
  }

  return { ready, setConfig, kick, onSample, snapshot };
}
