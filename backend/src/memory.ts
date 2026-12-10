// Memory Center read side: overview, search across stored memory, and a full agent profile.
import { Pool, q, T } from './db';

const ROLE = ['?', 'user', 'assistant', 'system'];
const like = (s: string) => '%' + s.replace(/[\\%_\[]/g, (c) => '\\' + c) + '%';

export async function overview(pool: Pool) {
  const c = await q(pool, `SELECT
    (SELECT COUNT(*) FROM core.Agents WHERE IsDeleted = 0) AS agents, (SELECT COUNT(*) FROM core.Projects) AS projects,
    (SELECT COUNT(*) FROM chat.Conversations) AS conversations, (SELECT COUNT(*) FROM chat.Messages) AS messages,
    (SELECT COUNT(*) FROM work.ExecutionRuns) AS runs, (SELECT COUNT(*) FROM work.Tasks) AS tasks,
    (SELECT COUNT(*) FROM memory.Decisions) AS decisions, (SELECT COUNT(*) FROM memory.AgentCheckpoints) AS checkpoints,
    (SELECT COUNT(*) FROM memory.ConversationSummaries) AS summaries, (SELECT COUNT(*) FROM chat.Attachments) AS attachments`);
  const projects = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name,
    (SELECT COUNT(*) FROM core.Agents a WHERE a.ProjectId = p.ProjectId AND a.IsDeleted = 0) AS agents,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId) AS tasks FROM core.Projects p ORDER BY p.Name`);
  return { counts: c[0], projects };
}

export async function search(pool: Pool, text: string, { agentId = null as string | null, limit = 40, projectId = null as string | null, from = null as string | null, to = null as string | null, role = null as string | null } = {}) {
  const t = text.trim().slice(0, 100);
  if (!t) return { query: t, results: [] };
  const n = Math.min(Math.max(limit, 1), 100);
  const d = (x: string | null) => { const v = x ? new Date(x) : null; return v && !isNaN(v.getTime()) ? v : null; };
  const roleNo = role === 'user' ? 1 : role === 'assistant' ? 2 : null;
  const p: Record<string, [any, any]> = { p: [T.str(220), like(t)], n: [T.int(), n], a: [T.id(), agentId], pr: [T.str(100), projectId], f: [T.time(), d(from)], to: [T.time(), d(to)], r: [T.tiny(), roleNo] };
  const msgs = await q(pool, `
    SELECT TOP (@n) m.MessageId, m.AgentId, a.Name AS AgentName, m.ConversationId, m.SequenceNumber, m.Role, m.CreatedAt,
      SUBSTRING(m.Content, CASE WHEN CHARINDEX(@raw, m.Content) > 80 THEN CHARINDEX(@raw, m.Content) - 80 ELSE 1 END, 320) AS Snippet
    FROM chat.Messages m JOIN core.Agents a ON a.AgentId = m.AgentId
    WHERE m.Content LIKE @p ESCAPE '\\' AND (@a IS NULL OR m.AgentId = @a) AND (@pr IS NULL OR a.ProjectId = @pr)
      AND (@f IS NULL OR m.CreatedAt >= @f) AND (@to IS NULL OR m.CreatedAt <= @to) AND (@r IS NULL OR m.Role = @r) ORDER BY m.MessageId DESC`, { ...p, raw: [T.str(100), t] });
  const noMsgFilter = !roleNo;
  const tasks = !noMsgFilter ? [] : await q(pool, `SELECT TOP (@n) TaskId, Title, Status, AssignedAgentId, ProjectId FROM work.Tasks
    WHERE Title LIKE @p ESCAPE '\\' AND (@a IS NULL OR AssignedAgentId = @a) ORDER BY UpdatedAt DESC`, p);
  const decisions = await q(pool, `SELECT TOP (@n) Decision, ProjectId, AgentId, CreatedAt FROM memory.Decisions
    WHERE Decision LIKE @p ESCAPE '\\' AND (@a IS NULL OR AgentId = @a) ORDER BY CreatedAt DESC`, p);
  const cps = await q(pool, `SELECT TOP (@n) AgentId, Reason, Summary, NextAction, CreatedAt FROM memory.AgentCheckpoints
    WHERE (Summary LIKE @p ESCAPE '\\' OR NextAction LIKE @p ESCAPE '\\') AND (@a IS NULL OR AgentId = @a) ORDER BY CreatedAt DESC`, p);
  return {
    query: t,
    results: [
      ...msgs.map((r: any) => ({ type: 'message', agentId: r.AgentId, agentName: r.AgentName, conversationId: r.ConversationId, sequence: r.SequenceNumber, role: ROLE[r.Role] || '?', at: r.CreatedAt, text: r.Snippet })),
      ...tasks.map((r: any) => ({ type: 'task', agentId: r.AssignedAgentId, title: r.Title, status: r.Status, projectId: r.ProjectId })),
      ...decisions.map((r: any) => ({ type: 'decision', agentId: r.AgentId, projectId: r.ProjectId, text: r.Decision, at: r.CreatedAt })),
      ...cps.map((r: any) => ({ type: 'checkpoint', agentId: r.AgentId, reason: r.Reason, text: r.NextAction || r.Summary, at: r.CreatedAt })),
    ],
  };
}

export async function agentProfile(pool: Pool, agentId: string) {
  const a: Record<string, [any, any]> = { a: [T.id(), agentId] };
  const agent = await q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.Role AS role, a.Environment AS environment, a.Status AS status,
    a.ReviewReason AS reviewReason, a.ConversationId AS conversationId, a.CreatedAt AS createdAt, p.ProjectId AS projectId, p.Name AS projectName
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId WHERE a.AgentId = @a`, a);
  if (!agent.length) return null;
  const conversations = await q(pool, `SELECT c.ConversationId AS conversationId, c.Url AS url, c.Status AS status, c.PreviousConversationId AS previousConversationId,
    c.EndedReason AS endedReason, c.CreatedAt AS createdAt, c.LastActivityAt AS lastActivityAt,
    (SELECT COUNT(*) FROM chat.Messages m WHERE m.ConversationId = c.ConversationId) AS messages
    FROM chat.Conversations c WHERE c.AgentId = @a ORDER BY c.CreatedAt`, a);
  const recent = await q(pool, `SELECT TOP 40 MessageId, ConversationId, SequenceNumber, Role, Content, Source, CreatedAt FROM chat.Messages WHERE AgentId = @a ORDER BY MessageId DESC`, a);
  const runs = await q(pool, `SELECT TOP 15 RunId AS runId, Mode AS mode, Status AS status, Phase AS phase, CompletedCycles AS cycles, MaxCycles AS maxCycles,
    Rollovers AS rollovers, StopReason AS stopReason, Prompt AS prompt, StartedAt AS startedAt, FinishedAt AS finishedAt
    FROM work.ExecutionRuns WHERE AgentId = @a ORDER BY StartedAt DESC`, a);
  const tasks = await q(pool, `SELECT TOP 60 TaskId AS taskId, Title AS title, Status AS status, Kind AS kind, UpdatedAt AS updatedAt FROM work.Tasks
    WHERE AssignedAgentId = @a ORDER BY UpdatedAt DESC`, a);
  const decisions = await q(pool, `SELECT TOP 30 Decision AS decision, AgentId AS agentId, CreatedAt AS createdAt FROM memory.Decisions
    WHERE ProjectId = @p ORDER BY CreatedAt DESC`, { p: [T.str(100), agent[0].projectId] });
  const checkpoints = await q(pool, `SELECT TOP 15 Reason AS reason, Summary AS summary, NextAction AS nextAction, CreatedAt AS createdAt FROM memory.AgentCheckpoints
    WHERE AgentId = @a ORDER BY CreatedAt DESC`, a);
  const summaries = await q(pool, `SELECT TOP 10 Summary AS summary, ConversationId AS conversationId, CreatedAt AS createdAt FROM memory.ConversationSummaries
    WHERE AgentId = @a ORDER BY CreatedAt DESC`, a);
  const events = await q(pool, `SELECT TOP 25 EventType AS type, Severity AS severity, Message AS message, CreatedAt AS createdAt FROM audit.ActivityEvents
    WHERE AgentId = @a ORDER BY CreatedAt DESC`, a);
  const runtime = await q(pool, `SELECT ConnectionStatus AS connection, ReadinessStatus AS readiness, ReadinessReason AS reason, ExecutionStatus AS execution, LastObservedAt AS observedAt
    FROM work.AgentRuntimeState WHERE AgentId = @a`, a);
  const lastUser = recent.find((m: any) => m.Role === 1);
  const stopPoint = {
    checkpoint: checkpoints[0] || null, lastRun: runs[0] || null,
    lastPrompt: lastUser ? { text: String(lastUser.Content).slice(0, 500), at: lastUser.CreatedAt } : null,
    openTasks: tasks.filter((t: any) => !['accepted', 'cancelled', 'done'].includes(t.status)).length,
  };
  return {
    agent: agent[0], runtime: runtime[0] || null, stopPoint, conversations, runs, tasks, decisions: decisions.reverse(), checkpoints, summaries, events,
    messages: recent.reverse().map((m: any) => ({ messageId: Number(m.MessageId), conversationId: m.ConversationId, sequence: m.SequenceNumber, role: ROLE[m.Role] || '?', content: m.Content, source: m.Source, at: m.CreatedAt })),
  };
}

export async function conversationsList(pool: Pool, { agentId = null as string | null, projectId = null as string | null, limit = 50, offset = 0 } = {}) {
  return q(pool, `SELECT c.ConversationId AS conversationId, c.Url AS url, c.Status AS status, c.EndedReason AS endedReason, c.CreatedAt AS createdAt, c.LastActivityAt AS lastActivityAt,
      a.AgentId AS agentId, a.Name AS agentName, p.ProjectId AS projectId, p.Name AS projectName,
      (SELECT COUNT(*) FROM chat.Messages m WHERE m.ConversationId = c.ConversationId) AS messages
    FROM chat.Conversations c JOIN core.Agents a ON a.AgentId = c.AgentId JOIN core.Projects p ON p.ProjectId = a.ProjectId
    WHERE (@a IS NULL OR c.AgentId = @a) AND (@pr IS NULL OR a.ProjectId = @pr)
    ORDER BY ISNULL(c.LastActivityAt, c.CreatedAt) DESC OFFSET @o ROWS FETCH NEXT @n ROWS ONLY`,
  { a: [T.id(), agentId], pr: [T.str(100), projectId], o: [T.int(), Math.max(offset, 0)], n: [T.int(), Math.min(Math.max(limit, 1), 200)] });
}

/** One page of a conversation, oldest first; `afterSeq` continues from the last loaded message. */
export async function conversationMessages(pool: Pool, conversationId: string, { afterSeq = 0, limit = 100 } = {}) {
  const info = await q(pool, `SELECT c.ConversationId AS conversationId, c.Url AS url, c.Status AS status, c.AgentId AS agentId, a.Name AS agentName,
    (SELECT COUNT(*) FROM chat.Messages m WHERE m.ConversationId = c.ConversationId) AS total FROM chat.Conversations c JOIN core.Agents a ON a.AgentId = c.AgentId WHERE c.ConversationId = @c`, { c: [T.id(), conversationId] });
  if (!info.length) return null;
  const rows = await q(pool, `SELECT TOP (@n) MessageId, SequenceNumber, Role, Content, Source, CreatedAt FROM chat.Messages
    WHERE ConversationId = @c AND SequenceNumber > @s ORDER BY SequenceNumber`, { c: [T.id(), conversationId], s: [T.int(), afterSeq], n: [T.int(), Math.min(Math.max(limit, 1), 500)] });
  return { conversation: info[0], messages: rows.map((m: any) => ({ messageId: Number(m.MessageId), sequence: m.SequenceNumber, role: ROLE[m.Role] || '?', content: m.Content, source: m.Source, at: m.CreatedAt })) };
}

export async function exportData(pool: Pool, { agentId = null as string | null, conversationId = null as string | null } = {}) {
  const rows = await q(pool, `SELECT m.ConversationId, m.AgentId, m.SequenceNumber, m.Role, m.Content, m.Source, m.CreatedAt FROM chat.Messages m
    WHERE (@a IS NULL OR m.AgentId = @a) AND (@c IS NULL OR m.ConversationId = @c) ORDER BY m.ConversationId, m.SequenceNumber`, { a: [T.id(), agentId], c: [T.id(), conversationId] });
  return { exportedAt: new Date().toISOString(), count: rows.length, messages: rows.map((m: any) => ({ conversationId: m.ConversationId, agentId: m.AgentId, sequence: m.SequenceNumber, role: ROLE[m.Role] || '?', content: m.Content, source: m.Source, at: m.CreatedAt })) };
}

export async function storageInfo(pool: Pool) {
  const db = await q(pool, `SELECT CAST(SUM(size) * 8.0 / 1024 AS DECIMAL(12,1)) AS dbMb FROM sys.database_files`);
  const files = await q(pool, `SELECT COUNT(*) AS files, ISNULL(SUM(SizeBytes), 0) AS bytes FROM chat.Attachments`);
  const text = await q(pool, `SELECT ISNULL(SUM(CAST(ContentLength AS BIGINT)), 0) AS chars FROM chat.Messages`);
  return { databaseMb: Number(db[0].dbMb), files: files[0].files, filesBytes: Number(files[0].bytes), messageChars: Number(text[0].chars) };
}
