// Sync handlers: the extension's outbox events, applied idempotently. Each event runs in its own
// transaction together with its receipt (audit.SyncReceipts), so a re-sent event is a no-op.
// Messages are stored incrementally: one row per prompt/reply, deduplicated by ClientKey and by the
// provider's message id, numbered per conversation in arrival order.
import crypto from 'node:crypto';
import { markRequestSent } from './tasks';
import { Pool, Tx, inTx, q, T, toDate, cut } from './db';

export interface SyncEvent { key: string; type: string; at?: number; payload: any }
export interface SyncResult { key: string; status: 'applied' | 'duplicate' | 'failed'; error?: string; data?: any }

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();

async function ensureProject(tx: Tx, projectId: string, name?: string, isMock = false) {
  await q(tx, `
    IF NOT EXISTS (SELECT 1 FROM core.Projects WITH (UPDLOCK, HOLDLOCK) WHERE ProjectId = @id)
      INSERT core.Projects (ProjectId, Name, IsMock) VALUES (@id, @name, @mock);`,
  { id: [T.str(100), projectId], name: [T.str(200), cut(name || projectId, 200)], mock: [T.bit(), isMock ? 1 : 0] });
}

export const projectKeyForName = (name: string) => `name:${(String(name || 'Default').trim() || 'Default').toLowerCase()}`;

async function upsertProject(tx: Tx, p: any) {
  await ensureProject(tx, p.projectId, p.name, !!p.isMock);
  await q(tx, `UPDATE core.Projects SET Name = @name, IsMock = @mock, Status = ISNULL(@status, Status), UpdatedAt = SYSUTCDATETIME() WHERE ProjectId = @id`,
    { id: [T.str(100), p.projectId], name: [T.str(200), cut(p.name || p.projectId, 200)], mock: [T.bit(), p.isMock ? 1 : 0], status: [T.str(30), cut(p.status, 30)] });
}

async function upsertConversation(tx: Tx, c: any) {
  if (!c.conversationId) return;
  if (c.previousConversationId) {
    // The previous conversation must exist for the chain (it may never have been seen before).
    await q(tx, `
      IF NOT EXISTS (SELECT 1 FROM chat.Conversations WHERE ConversationId = @prev)
        INSERT chat.Conversations (ConversationId, AgentId, ProjectId, Url, Status) VALUES (@prev, @agent, @project, @purl, N'replaced');`,
    { prev: [T.id(), c.previousConversationId], agent: [T.id(), c.agentId], project: [T.str(100), c.projectId || null], purl: [T.str(400), cut(c.previousUrl || '', 400)] });
  }
  await q(tx, `
    IF EXISTS (SELECT 1 FROM chat.Conversations WITH (UPDLOCK, HOLDLOCK) WHERE ConversationId = @id)
      UPDATE chat.Conversations SET
        AgentId = @agent, ProjectId = ISNULL(@project, ProjectId), Url = CASE WHEN @url = N'' THEN Url ELSE @url END,
        PreviousConversationId = ISNULL(@prev, PreviousConversationId), Status = ISNULL(@status, Status),
        EndedReason = ISNULL(@reason, EndedReason), EndedAt = ISNULL(@ended, EndedAt)
      WHERE ConversationId = @id;
    ELSE
      INSERT chat.Conversations (ConversationId, AgentId, ProjectId, PreviousConversationId, Url, Status, EndedReason, CreatedAt, EndedAt)
      VALUES (@id, @agent, @project, @prev, @url, ISNULL(@status, N'active'), @reason, ISNULL(@created, SYSUTCDATETIME()), @ended);`,
  {
    id: [T.id(), c.conversationId], agent: [T.id(), c.agentId], project: [T.str(100), c.projectId || null],
    url: [T.str(400), cut(c.url || '', 400)], prev: [T.id(), c.previousConversationId || null],
    status: [T.str(20), cut(c.status, 20)], reason: [T.str(40), cut(c.endedReason, 40)],
    created: [T.time(), toDate(c.createdAt)], ended: [T.time(), toDate(c.endedAt)],
  });
}

async function upsertAgent(tx: Tx, a: any) {
  // The database owns project assignment (agents can be moved); the extension's project name only seeds new agents.
  const hit = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @id', { id: [T.id(), a.agentId] });
  const projectId = hit.length ? hit[0].ProjectId : (a.projectId || projectKeyForName(a.projectName));
  if (!hit.length) await ensureProject(tx, projectId, a.projectName || a.projectId);
  await q(tx, `
    IF EXISTS (SELECT 1 FROM core.Agents WITH (UPDLOCK, HOLDLOCK) WHERE AgentId = @id)
      UPDATE core.Agents SET Name = @name, Role = ISNULL(@role, Role), Environment = @env, Provider = @provider,
        Status = @status, ReviewReason = @review, ConversationId = @conv, ProfileInstanceId = ISNULL(@profile, ProfileInstanceId),
        IsDeleted = @deleted, UpdatedAt = SYSUTCDATETIME()
      WHERE AgentId = @id;
    ELSE
      INSERT core.Agents (AgentId, ProjectId, Name, Role, Environment, Provider, Status, ReviewReason, ConversationId, ProfileInstanceId, IsDeleted, CreatedAt)
      VALUES (@id, @project, @name, @role, @env, @provider, @status, @review, @conv, @profile, @deleted, ISNULL(@created, SYSUTCDATETIME()));`,
  {
    id: [T.id(), a.agentId], project: [T.str(100), projectId], name: [T.str(200), cut(a.name || a.agentId, 200)],
    role: [T.str(30), cut(a.role, 30)], env: [T.str(20), cut(a.environment, 20)], provider: [T.str(30), cut(a.provider || 'chatgpt', 30)],
    status: [T.str(30), cut(a.status, 30)], review: [T.str(500), cut(a.reviewReason, 500)], conv: [T.id(), a.conversationId || null],
    profile: [T.id(), a.profileInstanceId || null], deleted: [T.bit(), a.deleted ? 1 : 0], created: [T.time(), toDate(a.createdAt)],
  });
  for (const prev of a.previousConversations || []) {
    await upsertConversation(tx, { conversationId: prev.conversationId, agentId: a.agentId, projectId, url: prev.conversationUrl, status: 'replaced', endedReason: prev.reason, endedAt: prev.until });
  }
  if (a.conversationId) {
    const prevId = (a.previousConversations || []).slice(-1)[0]?.conversationId || null;
    await upsertConversation(tx, { conversationId: a.conversationId, agentId: a.agentId, projectId, url: a.conversationUrl, status: 'active', previousConversationId: prevId, createdAt: a.conversationSince });
  }
}

async function appendMessage(tx: Tx, m: any): Promise<{ messageId: number; sequence: number; duplicate: boolean }> {
  if (!m.agentId || !m.conversationId || !m.clientKey) throw new Error('message-missing-ids');
  const content = String(m.content ?? '');
  if (!content.trim()) throw new Error('message-empty');
  const agent = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a', { a: [T.id(), m.agentId] });
  if (!agent.length) throw new Error('agent-unknown');
  await upsertConversation(tx, { conversationId: m.conversationId, agentId: m.agentId, projectId: agent[0].ProjectId, url: m.conversationUrl || '' });
  const existing = await q(tx, `
    SELECT TOP 1 MessageId, SequenceNumber FROM chat.Messages WITH (UPDLOCK, HOLDLOCK)
    WHERE ConversationId = @c AND (ClientKey = @k OR (@ext IS NOT NULL AND ExternalMessageId = @ext))`,
  { c: [T.id(), m.conversationId], k: [T.key(), cut(m.clientKey, 200)], ext: [T.str(100), cut(m.externalId, 100)] });
  if (existing.length) return { messageId: Number(existing[0].MessageId), sequence: existing[0].SequenceNumber, duplicate: true };
  const rows = await q(tx, `
    DECLARE @seq INT = (SELECT ISNULL(MAX(SequenceNumber), 0) + 1 FROM chat.Messages WITH (UPDLOCK, HOLDLOCK) WHERE ConversationId = @c);
    INSERT chat.Messages (ConversationId, AgentId, ClientKey, ExternalMessageId, SequenceNumber, Role, Content, ContentHash, ContentLength, Source, CreatedAt)
    OUTPUT INSERTED.MessageId, INSERTED.SequenceNumber
    VALUES (@c, @a, @k, @ext, @seq, @role, @content, @hash, @len, @src, ISNULL(@at, SYSUTCDATETIME()));
    UPDATE chat.Conversations SET LastActivityAt = ISNULL(@at, SYSUTCDATETIME()) WHERE ConversationId = @c;`,
  {
    c: [T.id(), m.conversationId], a: [T.id(), m.agentId], k: [T.key(), cut(m.clientKey, 200)], ext: [T.str(100), cut(m.externalId, 100)],
    role: [T.tiny(), m.role === 'assistant' ? 2 : m.role === 'system' ? 3 : 1], content: [T.text(), content],
    hash: [T.bin(), sha(content)], len: [T.int(), content.length], src: [T.str(20), cut(m.source || 'drvo-send', 20)], at: [T.time(), toDate(m.at)],
  });
  return { messageId: Number(rows[0].MessageId), sequence: rows[0].SequenceNumber, duplicate: false };
}

async function recordCommand(tx: Tx, c: any) {
  let messageId: number | null = null;
  if (c.messageClientKey && c.conversationId) {
    const r = await q(tx, 'SELECT MessageId FROM chat.Messages WHERE ConversationId = @c AND ClientKey = @k', { c: [T.id(), c.conversationId], k: [T.key(), cut(c.messageClientKey, 200)] });
    messageId = r.length ? Number(r[0].MessageId) : null;
  }
  await q(tx, `
    IF NOT EXISTS (SELECT 1 FROM work.Commands WHERE IdempotencyKey = @key)
      INSERT work.Commands (IdempotencyKey, AgentId, ConversationId, RunId, Kind, Source, MessageId, SubmissionStatus, ErrorCode, Evidence, AttemptedAt, VerifiedAt)
      VALUES (@key, @agent, @conv, @run, @kind, @src, @msg, @status, @err, @ev, ISNULL(@at, SYSUTCDATETIME()), @vat);`,
  {
    key: [T.key(), cut(c.key, 200)], agent: [T.id(), c.agentId], conv: [T.id(), c.conversationId || null], run: [T.str(120), cut(c.runId, 120)],
    kind: [T.str(20), cut(c.kind || 'prompt', 20)], src: [T.str(20), cut(c.source, 20)], msg: [T.big(), messageId],
    status: [T.str(20), cut(c.status, 20)], err: [T.str(60), cut(c.errorCode, 60)],
    ev: [T.text(), c.evidence == null ? null : JSON.stringify(c.evidence).slice(0, 20000)], at: [T.time(), toDate(c.at)], vat: [T.time(), toDate(c.verifiedAt)],
  });
}

async function upsertRun(tx: Tx, r: any) {
  await q(tx, `
    IF EXISTS (SELECT 1 FROM work.ExecutionRuns WITH (UPDLOCK, HOLDLOCK) WHERE RunId = @id)
      UPDATE work.ExecutionRuns SET ConversationId = @conv, CompletedCycles = @cycles, Continuations = @cont, Rollovers = @roll,
        Status = @status, Phase = @phase, StopReason = @stop, FinishedAt = @fin, UpdatedAt = SYSUTCDATETIME()
      WHERE RunId = @id;
    ELSE
      INSERT work.ExecutionRuns (RunId, AgentId, ConversationId, Mode, Prompt, MaxCycles, CompletedCycles, Continuations, Rollovers, Status, Phase, StopReason, StartedAt, FinishedAt)
      VALUES (@id, @agent, @conv, @mode, @prompt, @max, @cycles, @cont, @roll, @status, @phase, @stop, ISNULL(@start, SYSUTCDATETIME()), @fin);`,
  {
    id: [T.str(120), cut(r.runId, 120)], agent: [T.id(), r.agentId], conv: [T.id(), r.conversationId || null], mode: [T.str(20), cut(r.mode, 20)],
    prompt: [T.str(4000), cut(r.prompt, 4000)], max: [T.int(), r.maxCycles ?? null], cycles: [T.int(), r.cycles || 0], cont: [T.int(), r.continuations || 0],
    roll: [T.int(), r.rollovers || 0], status: [T.str(20), cut(r.status, 20)], phase: [T.str(30), cut(r.phase, 30)], stop: [T.str(40), cut(r.stopReason, 40)],
    start: [T.time(), toDate(r.startedAt)], fin: [T.time(), ['running', 'paused'].includes(r.status) ? null : toDate(r.updatedAt)],
  });
}

async function upsertCycle(tx: Tx, c: any) {
  await q(tx, `
    IF EXISTS (SELECT 1 FROM work.ExecutionCycles WITH (UPDLOCK, HOLDLOCK) WHERE RunId = @run AND CycleNumber = @n)
      UPDATE work.ExecutionCycles SET Status = @status, ConversationId = ISNULL(@conv, ConversationId),
        StartedAt = ISNULL(StartedAt, @start), CompletedAt = ISNULL(@done, CompletedAt)
      WHERE RunId = @run AND CycleNumber = @n;
    ELSE
      INSERT work.ExecutionCycles (RunId, CycleNumber, ConversationId, Status, StartedAt, CompletedAt) VALUES (@run, @n, @conv, @status, @start, @done);`,
  {
    run: [T.str(120), cut(c.runId, 120)], n: [T.int(), c.cycleNumber], conv: [T.id(), c.conversationId || null],
    status: [T.str(20), cut(c.status, 20)], start: [T.time(), toDate(c.startedAt)], done: [T.time(), toDate(c.completedAt)],
  });
}

async function upsertRuntime(tx: Tx, s: any) {
  await q(tx, `
    IF EXISTS (SELECT 1 FROM work.AgentRuntimeState WITH (UPDLOCK, HOLDLOCK) WHERE AgentId = @id)
      UPDATE work.AgentRuntimeState SET ConversationId = @conv, ActiveRunId = @run, ConnectionStatus = @conn, ReadinessStatus = @ready,
        ReadinessReason = @reason, ExecutionStatus = @exec, LastObservedAt = @at, StateRevision = StateRevision + 1, UpdatedAt = SYSUTCDATETIME()
      WHERE AgentId = @id AND (LastObservedAt IS NULL OR LastObservedAt <= @at);
    ELSE
      INSERT work.AgentRuntimeState (AgentId, ConversationId, ActiveRunId, ConnectionStatus, ReadinessStatus, ReadinessReason, ExecutionStatus, LastObservedAt)
      VALUES (@id, @conv, @run, @conn, @ready, @reason, @exec, @at);`,
  {
    id: [T.id(), s.agentId], conv: [T.id(), s.conversationId || null], run: [T.str(120), cut(s.activeRunId, 120)], conn: [T.str(30), cut(s.connection, 30)],
    ready: [T.str(20), cut(s.readiness, 20)], reason: [T.str(60), cut(s.readinessReason, 60)], exec: [T.str(30), cut(s.execution, 30)], at: [T.time(), toDate(s.at) || new Date()],
  });
}

async function addCheckpoint(tx: Tx, c: any) {
  await q(tx, `
    IF NOT EXISTS (SELECT 1 FROM memory.AgentCheckpoints WHERE CheckpointKey = @key)
      INSERT memory.AgentCheckpoints (CheckpointKey, AgentId, ConversationId, RunId, Reason, Summary, NextAction, Data, CreatedAt)
      VALUES (@key, @agent, @conv, @run, @reason, @summary, @next, @data, ISNULL(@at, SYSUTCDATETIME()));`,
  {
    key: [T.key(), cut(c.key, 200)], agent: [T.id(), c.agentId], conv: [T.id(), c.conversationId || null], run: [T.str(120), cut(c.runId, 120)],
    reason: [T.str(60), cut(c.reason, 60)], summary: [T.text(), c.summary ?? null], next: [T.text(), c.nextAction ?? null],
    data: [T.text(), c.data == null ? null : JSON.stringify(c.data)], at: [T.time(), toDate(c.at)],
  });
}

async function addSummary(tx: Tx, s: any) {
  const conv = await q(tx, 'SELECT 1 AS x FROM chat.Conversations WHERE ConversationId = @c', { c: [T.id(), s.conversationId] });
  if (!conv.length) throw new Error('conversation-unknown');
  await q(tx, `
    IF NOT EXISTS (SELECT 1 FROM memory.ConversationSummaries WHERE SummaryKey = @key)
      INSERT memory.ConversationSummaries (SummaryKey, ConversationId, AgentId, Summary, ToMessageId, Source, CreatedAt)
      VALUES (@key, @c, @agent, @summary,
        (SELECT MAX(MessageId) FROM chat.Messages WHERE ConversationId = @c), @src, ISNULL(@at, SYSUTCDATETIME()));`,
  {
    key: [T.key(), cut(s.key, 200)], c: [T.id(), s.conversationId], agent: [T.id(), s.agentId], summary: [T.text(), String(s.summary || '')],
    src: [T.str(20), cut(s.source || 'manual', 20)], at: [T.time(), toDate(s.at)],
  });
}

/** Persist the bounded, structured task state already held by the existing engine.
 * This is a SQL read model, not a second scheduler or a source of new replies.
 * Keep provenance and round identity; do not duplicate raw chat text or drafts.
 */
export function orchestratorTaskData(t: any) {
  return {
    requirements: t.requirements, refs: t.refs, tests: t.tests, blockers: t.blockers,
    dependsOn: t.dependsOn, round: t.round,
    mission: t.mission, missionHistory: t.missionHistory, missionPaused: t.missionPaused,
    rootId: t.rootId, parentId: t.parentId, parentTaskId: t.parentTaskId,
    children: t.children, reviewCriteria: t.reviewCriteria,
    planRecord: t.planRecord, workerReport: t.workerReport, supervisorDecision: t.supervisorDecision,
    lastSupervisorDecision: t.lastSupervisorDecision,
    approved: t.approved, blockedReason: t.blockedReason, cancelled: t.cancelled,
  };
}

/** Orchestrator state (projects, tasks + criteria, decisions, checkpoints) mirrored into tables. */
async function applyOrchestrator(tx: Tx, state: any) {
  for (const p of Object.values<any>(state?.projects || {})) {
    await upsertProject(tx, { projectId: p.id, name: p.name, isMock: !!p.mock, status: p.paused ? 'paused' : 'active' });
    for (const d of p.decisions || []) {
      await q(tx, `
        IF NOT EXISTS (SELECT 1 FROM memory.Decisions WHERE DecisionId = @id)
          INSERT memory.Decisions (DecisionId, ProjectId, TaskId, AgentId, Decision, CreatedAt) VALUES (@id, @p, @t, @a, @d, @at);`,
      { id: [T.str(150), cut(`${p.id}:${d.id}`, 150)], p: [T.str(100), p.id], t: [T.str(150), cut(d.taskId, 150)], a: [T.id(), cut(d.by, 64)], d: [T.text(), String(d.text || '')], at: [T.time(), toDate(d.at)] });
    }
  }
  for (const t of Object.values<any>(state?.tasks || {})) {
    const data = orchestratorTaskData(t);
    await q(tx, `
      IF EXISTS (SELECT 1 FROM work.Tasks WITH (UPDLOCK, HOLDLOCK) WHERE TaskId = @id)
        UPDATE work.Tasks SET ProjectId = @p, ParentTaskId = @parent, AssignedAgentId = @agent, SupervisorId = @sup, Kind = @kind, Title = @title,
          Status = @status, Criteria = @criteria, Data = @data, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @id;
      ELSE
        INSERT work.Tasks (TaskId, ProjectId, ParentTaskId, AssignedAgentId, SupervisorId, Kind, Title, Status, Criteria, Data, CreatedAt)
        VALUES (@id, @p, @parent, @agent, @sup, @kind, @title, @status, @criteria, @data, @at);`,
    {
      id: [T.str(150), cut(t.id, 150)], p: [T.str(100), cut(t.projectId, 100)], parent: [T.str(150), cut(t.rootId && t.rootId !== t.id ? t.rootId : t.parentTaskId, 150)],
      agent: [T.id(), cut(t.agentId, 64)], sup: [T.id(), cut(t.supervisorId, 64)], kind: [T.str(20), cut(t.kind, 20)], title: [T.str(400), cut(t.title, 400)],
      status: [T.str(40), cut(t.status, 40)], criteria: [T.text(), t.criteria ? JSON.stringify(t.criteria) : null], data: [T.text(), JSON.stringify(data)], at: [T.time(), toDate(t.createdAt)],
    });
  }
  for (const [agentId, ctx] of Object.entries<any>(state?.contexts || {})) {
    for (const c of ctx.checkpoints || []) {
      if (!c?.checkpoint) continue; // summaries only (UI projection) carry no checkpoint body
      const next = (c.checkpoint.tasks || []).map((t: any) => `${t.title}: ${t.nextAction}`).join('\n');
      await addCheckpoint(tx, { key: `orch:${agentId}:${c.at}`, agentId, reason: c.reason, summary: null, nextAction: next || null, data: c.checkpoint, at: c.at });
    }
  }
}

/** Auto Pilot captured reply: full last-assistant-reply text linked to the exact
 * orchestration unit/root/project/agent and the instruction hash it answers.
 * Content is stored whole (NVARCHAR(MAX)); Truncated is only set when the page-side
 * capture bound was hit, and the extension logs that explicitly — never silent. */
async function upsertCapturedReply(tx: Tx, r: any) {
  if (!r.agentId || !r.conversationId || !r.turnKey) throw new Error('reply-missing-ids');
  const content = String(r.content ?? '');
  if (!content.trim()) throw new Error('reply-empty');
  const agent = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a', { a: [T.id(), r.agentId] });
  const projectId = r.projectId || (agent.length ? agent[0].ProjectId : null);
  await upsertConversation(tx, { conversationId: r.conversationId, agentId: r.agentId, projectId, url: r.conversationUrl || '' });
  const rows = await q(tx, `
    UPDATE chat.CapturedReplies SET
      AgentId = @agent, ProjectId = ISNULL(@project, ProjectId), RootId = ISNULL(@root, RootId), UnitId = ISNULL(@unit, UnitId),
      InstructionHash = ISNULL(@ih, InstructionHash), PacketStatus = ISNULL(@ps, PacketStatus), FromAgentId = ISNULL(@from, FromAgentId),
      Content = @content, ContentHash = @hash, ContentLength = @len, Truncated = @trunc, CapturedAt = ISNULL(@at, CapturedAt)
    WHERE ConversationId = @c AND TurnKey = @t;
    IF @@ROWCOUNT = 0
      INSERT chat.CapturedReplies (AgentId, ConversationId, ProjectId, RootId, UnitId, TurnKey, InstructionHash, PacketStatus, FromAgentId, Content, ContentHash, ContentLength, Truncated, CapturedAt)
      VALUES (@agent, @c, @project, @root, @unit, @t, @ih, @ps, @from, @content, @hash, @len, @trunc, ISNULL(@at, SYSUTCDATETIME()));
    SELECT ReplyId AS id FROM chat.CapturedReplies WHERE ConversationId = @c AND TurnKey = @t;`,
  {
    agent: [T.id(), r.agentId], c: [T.id(), r.conversationId], project: [T.str(100), projectId || null],
    root: [T.str(150), cut(r.rootId, 150)], unit: [T.str(150), cut(r.unitId, 150)],
    t: [T.str(200), cut(r.turnKey, 200)], ih: [T.str(64), cut(r.instructionHash, 64)],
    ps: [T.str(30), cut(r.packetStatus, 30)], from: [T.id(), r.fromAgentId || null],
    content: [T.text(), content], hash: [T.bin(), sha(content)], len: [T.int(), content.length],
    trunc: [T.bit(), r.truncated ? 1 : 0], at: [T.time(), toDate(r.at)],
  });
  return { replyId: Number(rows[0]?.id ?? rows[0]?.ReplyId ?? 0) };
}

async function logEvent(tx: Tx, e: any) {
  await q(tx, `
    IF NOT EXISTS (SELECT 1 FROM audit.ActivityEvents WHERE ClientKey = @key)
      INSERT audit.ActivityEvents (ClientKey, AgentId, ProjectId, TaskId, EventType, Severity, IsAudit, Message, Metadata, CreatedAt)
      VALUES (@key, @agent, @project, @task, @type, @sev, @audit, @msg, @meta, ISNULL(@at, SYSUTCDATETIME()));`,
  {
    key: [T.key(), cut(e.key, 200)], agent: [T.id(), cut(e.agentId, 64)], project: [T.str(100), cut(e.projectId, 100)], task: [T.str(150), cut(e.taskId, 150)],
    type: [T.str(80), cut(e.event || 'event', 80)], sev: [T.str(10), cut(e.level || 'info', 10)], audit: [T.bit(), e.audit ? 1 : 0],
    msg: [T.str(1000), cut(e.msg, 1000)], meta: [T.text(), e.data == null ? null : JSON.stringify(e.data).slice(0, 20000)], at: [T.time(), toDate(e.at)],
  });
}

async function upsertSetting(tx: Tx, s: any) {
  await q(tx, `
    IF EXISTS (SELECT 1 FROM core.Settings WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = @k)
      UPDATE core.Settings SET Value = @v, UpdatedAt = SYSUTCDATETIME() WHERE SettingKey = @k;
    ELSE INSERT core.Settings (SettingKey, Value) VALUES (@k, @v);`,
  { k: [T.str(100), cut(s.key, 100)], v: [T.text(), JSON.stringify(s.value ?? null)] });
}

const HANDLERS: Record<string, (tx: Tx, p: any) => Promise<any>> = {
  'project.upsert': upsertProject,
  'agent.upsert': upsertAgent,
  'conversation.upsert': upsertConversation,
  'message.append': appendMessage,
  'command.record': recordCommand,
  'run.upsert': upsertRun,
  'cycle.upsert': upsertCycle,
  'runtime.state': upsertRuntime,
  'checkpoint.add': addCheckpoint,
  'summary.add': addSummary,
  'orchestrator.snapshot': (tx, p) => applyOrchestrator(tx, p.state),
  'settings.upsert': upsertSetting,
  'event.log': logEvent,
  'execution.sent': markRequestSent,
  'agent.reply': upsertCapturedReply,
};
export const EVENT_TYPES = Object.keys(HANDLERS);

/** Apply events in order. Stops at the first failure so later events keep their order. */
export async function applyEvents(pool: Pool, events: SyncEvent[]): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  for (const ev of events) {
    const handler = HANDLERS[ev?.type];
    if (!ev?.key || !handler) { out.push({ key: ev?.key, status: 'failed', error: 'unknown-event' }); break; }
    try {
      const r = await inTx(pool, async (tx) => {
        const seen = await q(tx, 'SELECT 1 AS x FROM audit.SyncReceipts WITH (UPDLOCK, HOLDLOCK) WHERE IdempotencyKey = @k', { k: [T.key(), cut(ev.key, 200)] });
        if (seen.length) return { duplicate: true };
        const data = await handler(tx, ev.payload || {});
        await q(tx, 'INSERT audit.SyncReceipts (IdempotencyKey, EventType) VALUES (@k, @t)', { k: [T.key(), cut(ev.key, 200)], t: [T.str(60), ev.type] });
        return { duplicate: false, data };
      });
      out.push({ key: ev.key, status: r.duplicate ? 'duplicate' : 'applied', data: r.data ?? undefined });
    } catch (e: any) {
      out.push({ key: ev.key, status: 'failed', error: String(e?.message || e).slice(0, 400) });
      break;
    }
  }
  return out;
}
