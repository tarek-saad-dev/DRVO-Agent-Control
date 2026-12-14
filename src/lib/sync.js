// Local storage sync: mirrors agents, projects, settings, prompts, replies and run state into the
// local DRVO backend (http://127.0.0.1:47321 -> SQL Server on this PC). The extension never talks to
// the database and holds no SQL credentials. Events wait in a local outbox and are sent in order;
// the backend ignores anything it already stored (idempotent keys). If the backend is down, nothing
// breaks: the outbox keeps the events and they are sent later. Never reads ChatGPT page content.
export const BACKEND_URL = 'http://127.0.0.1:47321';
const OUTBOX_KEY = 'syncOutbox';
const SNAPSHOT_KEYS = 'syncSnapshotKeys';
const OUTBOX_MAX = 3000;
const BATCH = 50;
const BATCH_BYTES = 4 * 1024 * 1024;
const REPLY_CACHE_KEY = 'agentReplies';
const REDUNDANT_REPLY_CACHE_BYTES = 1024 * 1024;
const MAX_TRIES = 5;
const RETRY_MS = 15_000;
// Only explicitly disposable observations may be evicted. Unknown event types
// keep the old bounded-failure behaviour, but are not evictable on capacity.
const disposable = e => e.type === 'runtime.state' || (e.type === 'event.log' && !e.payload?.audit);
const durable = e => ['agent.upsert','settings.upsert','orchestrator.snapshot','message.append','command.record','checkpoint.add','summary.add','execution.sent','run.upsert','cycle.upsert','agent.reply'].includes(e.type) || (e.type==='event.log' && !!e.payload?.audit);
const FAULT_KEY = 'syncQueueFault';
async function recordQueueFault(type, key, reason) {
  const fault = { type, key, reason, at: Date.now() };
  // Fixed-size persistent warning, not a second queue or a copy of message content.
  try { await chrome.storage.local.set({ [FAULT_KEY]: fault }); } catch {}
  await setStatus({ state: 'blocked', fault });
}

const TOKEN_KEY = 'backendToken';
let tokenCache = null;
async function getToken() { if (tokenCache) return tokenCache; tokenCache = (await chrome.storage.local.get(TOKEN_KEY))[TOKEN_KEY] || null; return tokenCache; }
/** One-time pairing: only succeeds while the Workspace page has opened its short pairing window (user action). */
export async function pairBackend() {
  try {
    const r = await fetch(`${BACKEND_URL}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(6000) });
    if (!r.ok) return false;
    const { token } = await r.json();
    if (typeof token !== 'string' || token.length < 32) return false;
    tokenCache = token; await chrome.storage.local.set({ [TOKEN_KEY]: token });
    return true;
  } catch { return false; }
}
/** Every backend call carries the pairing token. On 401/403 the token is dropped and a pairing attempt is made. */
export async function bfetch(path, init = {}) {
  let t = await getToken();
  if (!t && await pairBackend()) t = await getToken();
  const r = await fetch(`${BACKEND_URL}${path}`, { ...init, headers: { ...(init.headers || {}), ...(t ? { 'X-DRVO-Token': t } : {}) } });
  if (r.status === 401 && t) { tokenCache = null; await chrome.storage.local.remove(TOKEN_KEY); }
  return r;
}

let chain = Promise.resolve();
function locked(fn) { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; }

async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}
export { sha as hashText };

// Keep unresolved replies even during offline operation. Only an exact successful
// SQL receipt permits eviction of an old redundant local copy.
export function trimCapturedReplyCache(cache, tasks={}) {
  const result={}, candidates=[], protectedReply=r=>!r.synced ||
    (r.unitId && (!tasks[r.unitId] || !['completed','failed','cancelled'].includes(tasks[r.unitId].status)));
  for(const [id,entries] of Object.entries(cache||{})){
    result[id]=entries.filter(protectedReply);
    for(const r of entries.slice(-2))if(!protectedReply(r))candidates.push({id,r});
  }
  // Keep the newest redundant copies within a global budget, not N large
  // copies per agent without bound. Pending/unconfirmed records are exempt.
  const encoder=new TextEncoder();let used=0;
  for(const {id,r} of candidates.sort((a,b)=>(b.r.at||0)-(a.r.at||0))){
    const bytes=encoder.encode(JSON.stringify(r)).length;
    if(used+bytes>REDUNDANT_REPLY_CACHE_BYTES)continue;
    result[id].push(r);used+=bytes;
  }
  for(const [id,entries] of Object.entries(cache||{})){
    const keep=new Set(result[id]);
    result[id]=entries.filter(r=>keep.has(r));
  }
  return result;
}
export function cacheCapturedReply(agentId, entry) {
  return locked(async()=>{
    const local=await chrome.storage.local.get([REPLY_CACHE_KEY,'orchestrator.v2']);
    const all=local[REPLY_CACHE_KEY]||{};
    const old=all[agentId]||[];
    const match=old.find(r=>r.turnKey===entry.turnKey && r.conversationId===entry.conversationId);
    if(match){
      // A turn identity is immutable. Reusing its receipt key with changed
      // content or task association would falsely acknowledge another record.
      if(match.text!==entry.text || !!match.truncated!==!!entry.truncated ||
        ['agentId','projectId','rootId','unitId','instructionHash'].some(k=>(match[k]||null)!==(entry[k]||null)))throw Error('reply-turn-conflict');
      return;
    }
    all[agentId]=[...old,{...entry,synced:false}];
    await chrome.storage.local.set({[REPLY_CACHE_KEY]:trimCapturedReplyCache(all,local['orchestrator.v2']?.tasks)});
  });
}
function receiptConfirmedReplies(cache, batch, done) {
  let changed=false;
  const byAgent=new Map();
  for(const e of batch){
    if(e.type!=='agent.reply' || !done.has(e.key))continue;
    const p=e.payload;
    const records=byAgent.get(p.agentId)||[];records.push(p);byAgent.set(p.agentId,records);
  }
  for(const [id,records] of byAgent){
    if(!cache[id])continue;
    cache[id]=cache[id].map(r=>{
      if(r.synced || !records.some(p=>p.conversationId===r.conversationId && p.turnKey===r.turnKey && p.content===r.text && !!p.truncated===!!r.truncated))return r;
      changed=true;return {...r,synced:true};
    });
  }
  return changed;
}
function boundedBatch(box){
  const batch=[];let bytes=16;
  const encoder=new TextEncoder();
  for(const e of box.slice(0,BATCH)){
    const size=encoder.encode(JSON.stringify({key:e.key,type:e.type,at:e.at,payload:e.payload})).length+1;
    if(batch.length && bytes+size>BATCH_BYTES)break;
    batch.push(e);bytes+=size;
  }
  return batch;
}

async function readBox() { return (await chrome.storage.local.get(OUTBOX_KEY))[OUTBOX_KEY] || []; }
async function writeBox(box) { await chrome.storage.local.set({ [OUTBOX_KEY]: box }); }

async function setStatus(patch) {
  try {
    const cur = (await chrome.storage.session.get('syncStatus')).syncStatus || {};
    await chrome.storage.session.set({ syncStatus: { ...cur, ...patch } });
  } catch { /* status is informational */ }
}

/** Queue one event. A false return and persistent fault indicate a record was not queued.
 * Existing callers may remain best-effort; never silently evict accepted durable records.
 */
export function enqueue(type, payload, key, { snapshotScope, forgetSnapshotScope } = {}) {
  return locked(async () => {
    const box = await readBox();
    // A content fingerprint is not an event identity: A → B → A is a
    // legitimate later update. Persist only the latest queued fingerprint.
    const marks = snapshotScope || forgetSnapshotScope
      ? { ...((await chrome.storage.local.get(SNAPSHOT_KEYS))[SNAPSHOT_KEYS] || {}) } : null;
    const fingerprint = key;
    if (snapshotScope) {
      if (Object.hasOwn(marks,snapshotScope) && marks[snapshotScope] === fingerprint) return true;
      key = `${fingerprint}:${crypto.randomUUID()}`;
    }
    if (box.some(e => e.key === key)) return true;
    const event = { key, type, at: Date.now(), payload, tries: 0 };
    if (box.length >= OUTBOX_MAX) {
      // Don't remove the head while a request could be in flight; it may be
      // acknowledged by the backend. Prefer dropping only later observations.
      const index = box.findIndex((e,i) => i >= BATCH && disposable(e));
      if (index < 0 || disposable(event)) {
        if (!disposable(event)) await recordQueueFault(type,key,'outbox-capacity');
        return false;
      }
      box.splice(index,1);
    }
    if (marks) {
      if (snapshotScope) marks[snapshotScope] = fingerprint;
      if (forgetSnapshotScope) delete marks[forgetSnapshotScope];
      // One local write: a failed enqueue must not advance the fingerprint.
      await chrome.storage.local.set({ [OUTBOX_KEY]: [...box,event], [SNAPSHOT_KEYS]: marks });
    } else await writeBox([...box,event]);
    return true;
  }).then(ok => { if(ok || !disposable({type,payload})) scheduleFlush(); return ok; })
    .catch(async () => { if(!disposable({type,payload})) await recordQueueFault(type,key,'outbox-write-failed'); return false; });
}

let timer = null;
function scheduleFlush(delay = 300) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, delay);
  timer.unref?.();
}

let flushing = null;
export function flush() {
  return (flushing ||= doFlush().catch(async () => {
    // Local storage can fail after the backend committed a batch. Keep its
    // original receipt keys and retry the sync, never the underlying command.
    // This is a recoverable sync fault, not evidence of a lost enqueue.
    await setStatus({ state: 'error', error: 'outbox-storage-unavailable', at: Date.now() });
    scheduleFlush(RETRY_MS);
  }).finally(() => { flushing = null; }));
}

async function doFlush() {
  for (let guard = 0; guard < 200; guard++) {
    const box = await readBox();
    if (!box.length) {
      const fault = (await chrome.storage.local.get(FAULT_KEY))[FAULT_KEY] || null;
      await setStatus({ state: fault ? 'blocked' : 'synced', fault, pending: 0, blockedEvent: null, error: fault?.reason || null, at: Date.now() });
      retryFailedSnapshots();
      return;
    }
    const batch = boundedBatch(box);
    let results;
    try {
      const r = await bfetch('/sync', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch.map(({ key, type, at, payload }) => ({ key, type, at, payload })) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(r.status === 401 ? 'unpaired' : `http-${r.status}`);
      results = (await r.json()).results;
      // A receipt must correspond to the sent batch in order. Missing or
      // malformed receipts never acknowledge records or cause a tight loop.
      if (!Array.isArray(results) || !results.length || results.length > batch.length ||
        results.some((x,i)=>!x || x.key!==batch[i].key || !['applied','duplicate','failed'].includes(x.status) ||
          (x.status==='failed' && i!==results.length-1)) ||
        (results.length<batch.length && results.at(-1).status!=='failed')) throw Error('invalid-sync-receipts');
    } catch (e) {
      await setStatus({ state: 'offline', pending: box.length, error: String(e?.message || e).slice(0, 120), at: Date.now() });
      scheduleFlush(RETRY_MS);
      return;
    }
    const done = new Set(results.filter((x) => x.status === 'applied' || x.status === 'duplicate').map((x) => x.key));
    const failed = results.find((x) => x.status === 'failed');
    let blockedEvent = null;
    await locked(async () => {
      const cur = await readBox();
      const next = [];
      for (let e of cur) {
        if (done.has(e.key)) continue;
        if (failed && e.key === failed.key) {
          e = { ...e, tries: Math.min(MAX_TRIES,(e.tries || 0) + 1) };
          if (e.tries >= MAX_TRIES) {
            if (durable(e)) {
              blockedEvent = { key: e.key, type: e.type, error: String(failed.error||'').slice(0,160) };
            } else {
              await setStatus({ lastDropped: { key: e.key, type: e.type, error: failed.error, at: Date.now() } });
              continue;
            }
          }
        }
        next.push(e);
      }
      const local=await chrome.storage.local.get([REPLY_CACHE_KEY,'orchestrator.v2']);
      const cache=local[REPLY_CACHE_KEY]||{};
      if(receiptConfirmedReplies(cache,batch,done)){
        await chrome.storage.local.set({[OUTBOX_KEY]:next,[REPLY_CACHE_KEY]:trimCapturedReplyCache(cache,local['orchestrator.v2']?.tasks)});
      } else await writeBox(next);
    });
    if (failed) {
      await setStatus({ state: blockedEvent ? 'blocked' : 'error', blockedEvent, pending: (await readBox()).length, error: String(failed.error || '').slice(0, 160), at: Date.now() });
      // Retain a failed durable head and its dependent records in FIFO order.
      // Stop periodic retry after the bound. A later enqueue or explicit flush
      // can attempt recovery, with the same receipt keys.
      if(!blockedEvent) scheduleFlush(RETRY_MS);
      return;
    }
  }
  scheduleFlush(1000);
}

// ---------- mapping extension state -> backend events ----------
/** Mutable durable projections: suppress unchanged snapshots, not recurring states. */
export async function enqueueSnapshot(type,payload,scope) {
  const fingerprint = `${scope}:${await sha(JSON.stringify(payload))}`;
  return enqueue(type,payload,fingerprint,{snapshotScope:scope});
}
export function agentPayload(a) {
  return {
    agentId: a.id, name: a.name, projectId: a.projectId || null, projectName: a.project, role: a.role || null,
    environment: a.environment, provider: a.targetId === 'chatgpt' ? 'chatgpt' : a.targetId, status: a.connection,
    reviewReason: a.review?.reason || null, conversationId: a.conversationId, conversationUrl: a.conversationUrl,
    conversationSince: a.createdAt, profileInstanceId: a.profileInstanceId, createdAt: a.createdAt, deleted: false,
    previousConversations: (a.previousConversations || []).map((p) => ({ conversationId: p.conversationId, conversationUrl: p.conversationUrl, reason: p.reason, until: p.until })),
  };
}

let knownAgents = {};
async function syncAgents() {
  const agents = (await chrome.storage.local.get('agents')).agents || [];
  const seen = {};
  let queued = true;
  for (const a of agents) {
    const p = agentPayload(a);
    seen[a.id] = { name: p.name, projectName: p.projectName, conversationId: p.conversationId, conversationUrl: p.conversationUrl };
    if(!await enqueueSnapshot('agent.upsert',p,`agent:${a.id}`))queued=false;
  }
  for (const [id, old] of Object.entries(knownAgents)) {
    if (!seen[id]) {
      const ok=await enqueue('agent.upsert',{agentId:id,...old,deleted:true},`agent-del:${id}:${crypto.randomUUID()}`,{forgetSnapshotScope:`agent:${id}`});
      // Keep the pending deletion in memory if the durable enqueue failed.
      if(!ok){seen[id]=old;queued=false;}
    }
  }
  knownAgents = seen;
  return queued;
}

async function syncSettings() {
  const s = (await chrome.storage.local.get('settings')).settings;
  if (!s) return true;
  const { liveEnabled, ...rest } = s; // the live toggle is a local safety switch, not synced state
  return enqueueSnapshot('settings.upsert',{key:'extension',value:rest},'settings:extension');
}

async function syncOrchestrator() {
  const state = (await chrome.storage.local.get('orchestrator.v2'))['orchestrator.v2'];
  if (!state) return true;
  return enqueueSnapshot('orchestrator.snapshot',{state},'orch');
}

export async function syncRuns(runs) {
  for (const r of Object.values(runs || {})) {
    if (!r?.runId) continue;
    const conv = r.binding?.conversationId || null;
    const p = {
      runId: r.runId, agentId: r.agentId, conversationId: conv, mode: r.mode, prompt: r.prompt, maxCycles: r.maxCycles,
      cycles: r.cycles, continuations: r.continuations, rollovers: r.rollovers || 0, status: r.status, phase: r.phase,
      stopReason: r.stopReason, startedAt: r.startedAt, updatedAt: r.updatedAt,
    };
    await enqueue('run.upsert', p, `run:${r.runId}:${r.status}:${r.cycles}:${r.rollovers || 0}:${r.phase}`);
    if (r.cycles > 0) {
      await enqueue('cycle.upsert', { runId: r.runId, cycleNumber: r.cycles, conversationId: conv, status: 'completed', completedAt: r.updatedAt }, `cycle:${r.runId}:${r.cycles}`);
    }
    await enqueue('runtime.state', { agentId: r.agentId, conversationId: conv, activeRunId: r.status === 'running' ? r.runId : null, execution: r.status, readiness: r.phase, at: r.updatedAt }, `rt:${r.agentId}:${r.runId}:${r.status}:${r.phase}:${r.cycles}`);
  }
}

let snapTimer = null;
let rtTimer = null;
const snapshotOrder = [syncAgents, syncSettings, syncOrchestrator];
// Accumulate all dirty categories in one bounded, ordered batch. A later
// storage event must not discard an earlier category. A single one-shot timer
// also prevents continuous state changes from postponing the flush forever.
const dirtySnapshots = new Set();
const failedSnapshots = new Set(); // bounded by snapshotOrder.length; no duplicate data
let snapshotRunning = false;
async function syncSnapshotCategory(f) {
  try {
    if(await f()!==false){failedSnapshots.delete(f);return;}
  } catch { /* retry the current local source, never a command */ }
  failedSnapshots.add(f);
  scheduleFlush(RETRY_MS);
}
function retryFailedSnapshots() {
  if(!failedSnapshots.size)return;
  const pending=[...failedSnapshots];
  failedSnapshots.clear();
  scheduleSnapshot(pending);
}
function scheduleSnapshot(which) {
  for (const f of which) dirtySnapshots.add(f);
  if (snapTimer || snapshotRunning || !dirtySnapshots.size) return;
  snapTimer = setTimeout(async () => {
    snapTimer = null;
    snapshotRunning = true;
    try {
      const batch = snapshotOrder.filter(f => dirtySnapshots.has(f));
      dirtySnapshots.clear();
      for (const f of batch) await syncSnapshotCategory(f);
    } finally {
      snapshotRunning = false;
      if (dirtySnapshots.size) scheduleSnapshot([]);
    }
  }, 1500);
  snapTimer.unref?.();
}

/** Called once at service-worker start. Pushes the current state (one-time migration, idempotent) and follows changes. */
export function startSync() {
  const all = snapshotOrder;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      const fns = [];
      if (changes.agents) fns.push(syncAgents);
      if (changes.settings) fns.push(syncSettings);
      if (changes['orchestrator.v2']) fns.push(syncOrchestrator);
      if (fns.length) scheduleSnapshot(fns);
    } else if (area === 'session' && (changes.autoContinueRuns || changes.promptReadiness)) {
      if (changes.autoContinueRuns) syncRuns(changes.autoContinueRuns.newValue).catch(() => {});
      clearTimeout(rtTimer); rtTimer = setTimeout(() => syncRuntime().catch(() => {}), 800);
    }
  });
  (async () => {
    snapshotRunning=true;
    try { for (const f of all) await syncSnapshotCategory(f); }
    finally { snapshotRunning=false; if(dirtySnapshots.size)scheduleSnapshot([]); }
    const runs = (await chrome.storage.session.get('autoContinueRuns')).autoContinueRuns;
    await syncRuns(runs).catch(() => {});
    await syncRuntime().catch(() => {});
    scheduleFlush(100);
  })();
}

// ---------- recorder for engine events ----------
export async function recordEngineEvent(evt) {
  const { kind, agentId } = evt;
  if (kind === 'prompt') {
    const agent = ((await chrome.storage.local.get('agents')).agents || []).find((a) => a.id === agentId);
    if (!agent) return;
    const conv = agent.conversationId;
    const base = `${agentId}:${conv}:${evt.at}`;
    const verified = evt.result?.status === 'verified';
    if (verified) {
      await enqueue('message.append', { agentId, conversationId: conv, conversationUrl: agent.conversationUrl, clientKey: `prompt:${base}`, role: 'user', content: evt.command, source: 'drvo-send', at: evt.at }, `msg:prompt:${base}`);
    }
    await enqueue('command.record', {
      key: `cmd:${base}`, agentId, conversationId: conv, kind: 'prompt', source: evt.source || 'drvo', messageClientKey: verified ? `prompt:${base}` : null,
      status: evt.result?.status, errorCode: evt.result?.code || null, evidence: evt.result?.detail ?? null, at: evt.at, verifiedAt: verified ? Date.now() : null,
    }, `cmd:${base}:${evt.result?.status}`);
  } else if (kind === 'replies') {
    // Replies collected for the approved "conversation full" handover (the only place replies are read).
    for (const text of evt.replies || []) {
      const h = await sha(text);
      await enqueue('message.append', { agentId, conversationId: evt.conversationId, conversationUrl: evt.conversationUrl, clientKey: `reply:${h}`, role: 'assistant', content: text, source: 'rollover', at: evt.at }, `msg:reply:${evt.conversationId}:${h}`);
    }
  } else if (kind === 'rollover-sent') {
    const agent = ((await chrome.storage.local.get('agents')).agents || []).find((a) => a.id === agentId);
    if (!agent) return;
    const base = `${agentId}:${evt.conversationId}:${evt.at}`;
    await enqueue('agent.upsert', agentPayload(agent), `agent:${agentId}:${await sha(JSON.stringify(agentPayload(agent)))}`);
    await enqueue('message.append', { agentId, conversationId: evt.conversationId, conversationUrl: evt.conversationUrl, clientKey: `prompt:${base}`, role: 'user', content: evt.command, source: 'rollover', at: evt.at }, `msg:prompt:${base}`);
    await enqueue('command.record', { key: `cmd:${base}`, agentId, conversationId: evt.conversationId, kind: 'rollover', source: 'auto-continue', messageClientKey: `prompt:${base}`, status: 'verified', at: evt.at, verifiedAt: Date.now() }, `cmd:${base}`);
    await enqueue('checkpoint.add', { key: `cp:rollover:${base}`, agentId, conversationId: evt.conversationId, reason: 'rollover', summary: `Continued from ${evt.oldConversationId}`, nextAction: evt.prompt || null, at: evt.at }, `cp:rollover:${base}`);
  }
}

/** Stored context for continuing a new chat (last replies, checkpoint, summary, tasks, decisions). Null if the backend is down. */
export async function fetchContext(agentId) {
  try {
    const r = await bfetch(`/agents/${encodeURIComponent(agentId)}/context`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/** Prepared execution requests (human-approved send happens in the panel). Null if the backend is down. */
export async function fetchQueue(agentId) {
  try {
    const r = await bfetch(`/agents/${encodeURIComponent(agentId)}/queue`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    return (await r.json()).requests || [];
  } catch { return null; }
}

/** Agent hub: inbox, task queue, review/info requests, notifications, pending decisions, next action. Null if unavailable. */
export async function fetchHub(agentId) {
  try {
    const r = await bfetch(`/agents/${encodeURIComponent(agentId)}/hub`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

/** Report a VERIFIED send of a prepared request (never called for rejected/unknown sends). */
export async function reportExecutionSent(requestId, agentId, conversationId) {
  const k = `execsent:${requestId}`;
  await enqueue('execution.sent', { requestId, agentId, conversationId: conversationId || null, messageKey: k }, k);
}

// ---------- activity log + runtime/readiness state ----------
const SKIP_EVENTS = new Set(['readiness.sampled']);
export async function recordLog(entry, scope = {}) {
  if (SKIP_EVENTS.has(entry.event)) return;
  const h = await sha(`${entry.t}|${entry.event}|${entry.agentId}|${entry.msg}`);
  await enqueue('event.log', { key: `ev:${h}`, agentId: entry.agentId, projectId: scope.projectId || null, taskId: scope.taskId || null, event: entry.event, level: entry.level, audit: !!scope.audit, msg: entry.msg, data: entry.data, at: entry.t }, `ev:${h}`);
}

/** Connection / readiness / execution state per agent, from the single sources the UI also uses. */
export async function syncRuntime() {
  const agents = (await chrome.storage.local.get('agents')).agents || [];
  const ready = (await chrome.storage.session.get('promptReadiness')).promptReadiness || {};
  const runs = (await chrome.storage.session.get('autoContinueRuns')).autoContinueRuns || {};
  for (const a of agents) {
    // A readiness event can arrive before the debounced registry snapshot.
    if (!await enqueueSnapshot('agent.upsert', agentPayload(a), 'agent:' + a.id)) continue;
    const r = ready[a.id] || {};
    const st = r.status && typeof r.status === 'object' ? r.status : { state: r.status, reason: r.reason };
    const run = runs[a.id];
    const p = {
      agentId: a.id, conversationId: a.conversationId, connection: a.connection,
      readiness: st.state || null, readinessReason: st.reason || null,
      execution: run?.status || 'idle', activeRunId: run?.status === 'running' ? run.runId : null, at: Date.now(),
    };
    const sig = JSON.stringify([p.connection, p.readiness, p.readinessReason, p.execution, p.activeRunId, p.conversationId]);
    await enqueue('runtime.state', p, `rt2:${a.id}:${await sha(sig)}`);
  }
}
