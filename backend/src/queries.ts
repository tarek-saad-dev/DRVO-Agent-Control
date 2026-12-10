// Read side: what the extension and tools retrieve from the stored memory.
import { Pool, q, T } from './db';
import { contextPackage } from './tasks';

const ROLE = ['?', 'user', 'assistant', 'system'];
const msgRow = (r: any) => ({
  messageId: Number(r.MessageId), conversationId: r.ConversationId, sequence: r.SequenceNumber, role: ROLE[r.Role] || '?',
  content: r.Content, source: r.Source, externalId: r.ExternalMessageId, createdAt: r.CreatedAt,
});

export async function health(pool: Pool) {
  const v = await q(pool, `SELECT ISNULL(MAX(Version), 0) AS v, DB_NAME() AS db, @@VERSION AS server FROM audit.SchemaMigrations`);
  return { ok: true, database: v[0].db, schemaVersion: v[0].v, server: String(v[0].server).split('\n')[0] };
}

export async function listAgents(pool: Pool) {
  return q(pool, `
    SELECT a.AgentId AS agentId, a.Name AS name, a.ProjectId AS projectId, p.Name AS projectName, a.Environment AS environment,
           a.ConversationId AS conversationId, a.Status AS status, a.IsDeleted AS deleted,
           (SELECT COUNT(*) FROM chat.Conversations c WHERE c.AgentId = a.AgentId) AS conversations,
           (SELECT COUNT(*) FROM chat.Messages m WHERE m.AgentId = a.AgentId) AS messages,
           (SELECT COUNT(*) FROM work.ExecutionRuns r WHERE r.AgentId = a.AgentId) AS runs
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId ORDER BY p.Name, a.Name`);
}

export async function agentMessages(pool: Pool, agentId: string, { limit = 50, before = null as number | null, conversationId = null as string | null } = {}) {
  const rows = await q(pool, `
    SELECT TOP (@n) MessageId, ConversationId, SequenceNumber, Role, Content, Source, ExternalMessageId, CreatedAt
    FROM chat.Messages WHERE AgentId = @a AND (@before IS NULL OR MessageId < @before) AND (@c IS NULL OR ConversationId = @c)
    ORDER BY MessageId DESC`,
  { n: [T.int(), Math.min(Math.max(limit, 1), 500)], a: [T.id(), agentId], before: [T.big(), before], c: [T.id(), conversationId] });
  return rows.reverse().map(msgRow);
}

/** Everything needed to continue an agent's work in a new conversation. */
export async function agentContext(pool: Pool, agentId: string, replies = 5) {
  const agent = await q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.Role AS role, a.Instructions AS instructions, p.ProjectId AS projectId,
    p.Name AS projectName, p.Instructions AS projectInstructions FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId WHERE a.AgentId = @a`, { a: [T.id(), agentId] });
  if (!agent.length) return null;
  const last = await q(pool, `
    SELECT TOP (@n) MessageId, ConversationId, SequenceNumber, Role, Content, Source, ExternalMessageId, CreatedAt
    FROM chat.Messages WHERE AgentId = @a AND Role = 2 ORDER BY MessageId DESC`, { n: [T.int(), Math.min(Math.max(replies, 1), 20)], a: [T.id(), agentId] });
  const conversations = await q(pool, `SELECT ConversationId AS conversationId, Url AS url, Status AS status, PreviousConversationId AS previousConversationId,
    EndedReason AS endedReason, CreatedAt AS createdAt, LastActivityAt AS lastActivityAt FROM chat.Conversations WHERE AgentId = @a ORDER BY CreatedAt`, { a: [T.id(), agentId] });
  const checkpoint = await q(pool, `SELECT TOP 1 CheckpointKey AS [key], Reason AS reason, Summary AS summary, NextAction AS nextAction, CreatedAt AS createdAt
    FROM memory.AgentCheckpoints WHERE AgentId = @a ORDER BY CreatedAt DESC`, { a: [T.id(), agentId] });
  const summary = await q(pool, `SELECT TOP 1 s.Summary AS summary, s.ConversationId AS conversationId, s.CreatedAt AS createdAt
    FROM memory.ConversationSummaries s WHERE s.AgentId = @a ORDER BY s.CreatedAt DESC`, { a: [T.id(), agentId] });
  const run = await q(pool, `SELECT TOP 1 RunId AS runId, Status AS status, CompletedCycles AS cycles, MaxCycles AS maxCycles, StopReason AS stopReason,
    Prompt AS prompt, StartedAt AS startedAt FROM work.ExecutionRuns WHERE AgentId = @a ORDER BY StartedAt DESC`, { a: [T.id(), agentId] });
  const tasks = await q(pool, `SELECT TOP 20 TaskId AS taskId, Title AS title, Status AS status, Kind AS kind FROM work.Tasks
    WHERE AssignedAgentId = @a AND Status NOT IN (N'accepted', N'cancelled', N'done') ORDER BY UpdatedAt DESC`, { a: [T.id(), agentId] });
  const decisions = await q(pool, `SELECT TOP 10 Decision AS decision, CreatedAt AS createdAt FROM memory.Decisions WHERE ProjectId = @p ORDER BY CreatedAt DESC`,
    { p: [T.str(100), agent[0].projectId] });
  const pkg = await contextPackage(pool, agentId, null, replies);
  return {
    packageText: pkg?.text || null,
    agent: agent[0], lastReplies: last.reverse().map(msgRow), conversations,
    checkpoint: checkpoint[0] || null, summary: summary[0] || null, lastRun: run[0] || null, openTasks: tasks, decisions: decisions.reverse(),
  };
}
