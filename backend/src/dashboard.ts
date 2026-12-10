// CEO dashboard + reports. Everything is computed from stored data; progress comes from verified acceptance criteria only.
import { Pool, q, T } from './db';
import { extraAttention, dismissState } from './ops';

export async function dashboard(pool: Pool) {
  const c = (await q(pool, `SELECT
    (SELECT COUNT(*) FROM core.Projects WHERE IsMock = 0 AND IsTest = 0 AND Status <> N'archived') AS projects,
    (SELECT COUNT(*) FROM core.Projects WHERE IsMock = 0 AND IsTest = 0 AND Status = N'active') AS activeProjects,
    (SELECT COUNT(*) FROM core.Agents WHERE IsDeleted = 0 AND ArchivedAt IS NULL) AS agents,
    (SELECT COUNT(*) FROM core.Agents a LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId WHERE a.IsDeleted = 0 AND a.ArchivedAt IS NULL AND ISNULL(s.ConnectionStatus, a.Status) = N'connected') AS connected,
    (SELECT COUNT(*) FROM work.AgentRuntimeState s JOIN core.Agents a ON a.AgentId = s.AgentId WHERE a.IsDeleted = 0 AND s.ExecutionStatus = N'running') AS working,
    (SELECT COUNT(*) FROM work.Tasks WHERE Origin = N'ui' AND Status = N'in-progress') AS tasksInProgress,
    (SELECT COUNT(*) FROM work.Tasks WHERE Origin = N'ui' AND Status = N'completed') AS tasksCompleted,
    (SELECT COUNT(*) FROM work.Tasks WHERE Origin = N'ui' AND Status NOT IN (N'completed', N'cancelled') AND Deadline IS NOT NULL AND Deadline < SYSUTCDATETIME()) AS tasksOverdue,
    (SELECT COUNT(*) FROM chat.Conversations) AS conversations, (SELECT COUNT(*) FROM chat.Messages) AS messages`))[0];
  const attention: any[] = [];
  const add = (rows: any[], kind: string, f: (r: any) => any) => rows.forEach((r) => attention.push({ kind, ...f(r) }));
  add(await q(pool, `SELECT TaskId, Title, Status, ProjectId FROM work.Tasks WHERE Origin = N'ui' AND Status IN (N'blocked', N'needs-review', N'changes-requested')`), 'task', (r) => ({ id: r.TaskId, projectId: r.ProjectId, text: r.Title, reason: r.Status }));
  add(await q(pool, `SELECT TaskId, Title, ProjectId, Deadline FROM work.Tasks WHERE Origin = N'ui' AND Status NOT IN (N'completed', N'cancelled') AND Deadline < SYSUTCDATETIME()`), 'task', (r) => ({ id: r.TaskId, projectId: r.ProjectId, text: r.Title, reason: 'overdue' }));
  add(await q(pool, `SELECT AgentId, Name, ReviewReason FROM core.Agents WHERE IsDeleted = 0 AND ArchivedAt IS NULL AND ReviewReason IS NOT NULL`), 'agent', (r) => ({ id: r.AgentId, text: r.Name, reason: `needs review: ${r.ReviewReason}` }));
  add(await q(pool, `SELECT a.AgentId, a.Name FROM work.AgentRuntimeState s JOIN core.Agents a ON a.AgentId = s.AgentId WHERE a.IsDeleted = 0 AND a.ArchivedAt IS NULL AND s.ExecutionStatus = N'running' AND ISNULL(s.ConnectionStatus, N'') <> N'connected'`), 'agent', (r) => ({ id: r.AgentId, text: r.Name, reason: 'running but disconnected' }));
  add(await q(pool, `SELECT c.AgentId, a.Name, c.ErrorCode FROM work.Commands c JOIN core.Agents a ON a.AgentId = c.AgentId WHERE c.SubmissionStatus = N'unknown' AND c.AttemptedAt > DATEADD(DAY, -2, SYSUTCDATETIME())`), 'agent', (r) => ({ id: r.AgentId, text: r.Name, reason: 'unknown-outcome send (not resent)' }));
  add(await q(pool, `SELECT IssueId, Title, ProjectId FROM memory.Issues WHERE Status = N'open'`), 'issue', (r) => ({ id: String(r.IssueId), projectId: r.ProjectId, text: r.Title, reason: 'open issue' }));
  add(await q(pool, `SELECT m.MessageId, m.ProjectId, m.Kind, m.Body, m.TaskId FROM collab.AgentMessages m WHERE m.ToAgentId IS NULL AND m.Status = N'open'`), 'message', (r) => ({ id: String(r.MessageId), projectId: r.ProjectId, taskId: r.TaskId, text: String(r.Body).slice(0, 120), reason: `message: ${r.Kind}` }));
  add(await q(pool, `SELECT MeetingId, Title, ProjectId FROM collab.Meetings WHERE Status = N'planned' AND ScheduledAt IS NOT NULL AND ScheduledAt < SYSUTCDATETIME()`), 'meeting', (r) => ({ id: String(r.MeetingId), projectId: r.ProjectId, text: r.Title, reason: 'meeting due' }));
  attention.push(...(await extraAttention(pool)));
  const hidden = new Set((await q(pool, `SELECT ProjectId FROM core.Projects WHERE IsTest = 1 OR Status = N'archived'`)).map((x: any) => String(x.ProjectId).toLowerCase()));
  const shown = attention.filter((x) => !(x.projectId && hidden.has(String(x.projectId).toLowerCase()))).map((x) => ({ ...x, key: `${x.kind}:${x.id}:${x.reason}` }));
  const projects = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name, p.Status AS status,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui') AS tasks,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui' AND t.Status = N'completed') AS done,
    (SELECT TOP 1 t.Title FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui' AND t.Status = N'completed' ORDER BY t.CompletedAt DESC) AS lastDone
    FROM core.Projects p WHERE p.IsMock = 0 AND p.IsTest = 0 AND p.Status <> N'archived' ORDER BY p.Name`);
  const h = await q(pool, `SELECT ISNULL(MAX(Version), 0) AS v FROM audit.SchemaMigrations`);
  const dis = await dismissState(pool);
  return { counts: c, attention: shown.filter((x) => !dis.has(x.key)), dismissed: shown.filter((x) => dis.has(x.key)).length, projects, health: { database: 'ok', schemaVersion: h[0].v } };
}

export async function projectReport(pool: Pool, projectId: string) {
  const k = { p: [T.str(100), projectId] as [any, any] };
  const tasks = await q(pool, `SELECT t.TaskId AS taskId, t.Title AS title, t.Status AS status, t.Deadline AS deadline, a.Name AS agent,
      (SELECT COUNT(*) FROM work.AcceptanceCriteria c WHERE c.TaskId = t.TaskId) AS ct, (SELECT COUNT(*) FROM work.AcceptanceCriteria c WHERE c.TaskId = t.TaskId AND c.State = N'verified') AS cv,
      (SELECT COUNT(*) FROM work.TaskLinks l WHERE l.TaskId = t.TaskId AND l.Confirmed = 1) AS confirmed, (SELECT COUNT(*) FROM work.TaskLinks l WHERE l.TaskId = t.TaskId AND l.Confirmed = 0) AS reported
    FROM work.Tasks t LEFT JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE t.ProjectId = @p AND t.Origin = N'ui'`, k);
  const total = tasks.length, done = tasks.filter((t: any) => t.status === 'completed');
  const crit = tasks.reduce((s: number, t: any) => s + t.ct, 0), critOk = tasks.reduce((s: number, t: any) => s + t.cv, 0);
  const now = Date.now();
  return {
    projectId, tasks: total, completed: done.length, remaining: tasks.filter((t: any) => !['completed', 'cancelled'].includes(t.status)).map((t: any) => ({ taskId: t.taskId, title: t.title, status: t.status, agent: t.agent })),
    overdue: tasks.filter((t: any) => !['completed', 'cancelled'].includes(t.status) && t.deadline && new Date(t.deadline).getTime() < now).map((t: any) => t.title),
    completionByTasks: total ? Math.round((done.length / total) * 100) : null,
    completionByCriteria: crit ? Math.round((critOk / crit) * 100) : null,
    evidence: { confirmed: tasks.reduce((s: number, t: any) => s + t.confirmed, 0), reportedOnly: tasks.reduce((s: number, t: any) => s + t.reported, 0) },
    openIssues: await q(pool, `SELECT Title AS title FROM memory.Issues WHERE ProjectId = @p AND Status = N'open'`, k),
    decisions: await q(pool, `SELECT TOP 10 Decision AS decision, CreatedAt AS createdAt FROM memory.Decisions WHERE ProjectId = @p ORDER BY CreatedAt DESC`, k),
    milestones: await q(pool, `SELECT m.Title AS title, m.Status AS status, (SELECT COUNT(*) FROM work.Tasks t WHERE t.MilestoneId = m.MilestoneId) AS tasks, (SELECT COUNT(*) FROM work.Tasks t WHERE t.MilestoneId = m.MilestoneId AND t.Status = N'completed') AS done FROM core.ProjectMilestones m WHERE m.ProjectId = @p`, k),
  };
}

export async function agentReport(pool: Pool, agentId: string) {
  const k = { a: [T.id(), agentId] as [any, any] };
  const r = await q(pool, `SELECT
    SUM(CASE WHEN Status = N'completed' THEN 1 ELSE 0 END) AS completed, SUM(CASE WHEN Status NOT IN (N'completed', N'cancelled') THEN 1 ELSE 0 END) AS pending,
    AVG(CASE WHEN Status = N'completed' AND StartedAt IS NOT NULL THEN DATEDIFF(MINUTE, StartedAt, CompletedAt) END) AS avgMinutes
    FROM work.Tasks WHERE AssignedAgentId = @a AND Origin = N'ui'`, k);
  const rev = await q(pool, `SELECT COUNT(*) AS reviews, SUM(CASE WHEN r.Decision = N'approved' THEN 1 ELSE 0 END) AS approved FROM work.TaskReviews r JOIN work.Tasks t ON t.TaskId = r.TaskId WHERE t.AssignedAgentId = @a`, k);
  const runs = await q(pool, `SELECT COUNT(*) AS runs, ISNULL(SUM(CompletedCycles), 0) AS cycles FROM work.ExecutionRuns WHERE AgentId = @a`, k);
  return { ...r[0], ...rev[0], ...runs[0], note: 'cycles/prompts are activity, not progress' };
}

export async function companyReport(pool: Pool, days = 7) {
  const k = { d: [T.int(), days] as [any, any] };
  const done = await q(pool, `SELECT ProjectId AS projectId, COUNT(*) AS completed FROM work.Tasks WHERE Origin = N'ui' AND Status = N'completed' AND CompletedAt > DATEADD(DAY, -@d, SYSUTCDATETIME()) GROUP BY ProjectId`, k);
  const load = await q(pool, `SELECT a.Name AS agent, COUNT(*) AS openTasks FROM work.Tasks t JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE t.Origin = N'ui' AND t.Status NOT IN (N'completed', N'cancelled') GROUP BY a.Name ORDER BY openTasks DESC`);
  const stuck = await q(pool, `SELECT TOP 20 Title AS title, Status AS status, DATEDIFF(DAY, UpdatedAt, SYSUTCDATETIME()) AS idleDays FROM work.Tasks WHERE Origin = N'ui' AND Status IN (N'blocked', N'waiting', N'needs-review', N'changes-requested') ORDER BY UpdatedAt`);
  const pending = await q(pool, `SELECT COUNT(*) AS n FROM work.Tasks WHERE Origin = N'ui' AND Status = N'needs-review'`);
  return { days, completedByProject: done, workload: load, bottlenecks: stuck, pendingReviews: pending[0].n };
}
