// Management API: projects, milestones, agent profiles, knowledge, issues, decisions.
import crypto from 'node:crypto';
import { Pool, Tx, inTx, q, T, toDate, cut } from './db';

export const AGENT_ROLES = ['owner', 'project-manager', 'coordinator', 'supervisor', 'executor', 'reviewer', 'researcher', 'developer', 'designer', 'marketing', 'custom'];
export class Bad extends Error { status = 400; constructor(code: string) { super(code); } }
const uid = () => crypto.randomUUID();
const json = (v: any) => (v == null ? null : JSON.stringify(v));
const arr = (v: any) => (Array.isArray(v) ? v.map((x) => String(x).slice(0, 300)).filter(Boolean).slice(0, 50) : []);
const parse = (s: any) => { try { return s ? JSON.parse(s) : []; } catch { return []; } };

export async function audit(tx: Pool | Tx, { projectId = null as string | null, agentId = null as string | null, taskId = null as string | null, type = 'ui', message = '' }) {
  await q(tx, `INSERT audit.ActivityEvents (ClientKey, AgentId, ProjectId, TaskId, EventType, Severity, IsAudit, Message, CreatedAt)
    VALUES (@k, @a, @p, @t, @type, N'info', 1, @m, SYSUTCDATETIME())`,
  { k: [T.key(), `ui:${uid()}`], a: [T.id(), agentId], p: [T.str(100), projectId], t: [T.str(150), taskId], type: [T.str(80), type], m: [T.str(1000), cut(message, 1000)] });
}

// ---------------- projects ----------------
export async function projectsList(pool: Pool) {
  const rows = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name, p.Status AS status, p.Priority AS priority, p.IsTest AS isTest, p.Description AS description, p.ManagerAgentId AS managerAgentId, m.Name AS managerName,
    (SELECT COUNT(*) FROM core.Agents a WHERE a.ProjectId = p.ProjectId AND a.IsDeleted = 0 AND a.ArchivedAt IS NULL) AS agents,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId) AS tasks,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Status = N'completed') AS tasksDone,
    (SELECT COUNT(*) FROM core.ProjectMilestones x WHERE x.ProjectId = p.ProjectId AND x.Status = N'open') AS openMilestones
    FROM core.Projects p LEFT JOIN core.Agents m ON m.AgentId = p.ManagerAgentId WHERE p.IsMock = 0 ORDER BY CASE WHEN p.Status = N'archived' THEN 1 ELSE 0 END, p.Name`);
  return rows;
}

export async function projectDetail(pool: Pool, id: string) {
  const a: Record<string, [any, any]> = { p: [T.str(100), id] };
  const pr = await q(pool, `SELECT ProjectId AS projectId, Name AS name, Description AS description, Objective AS objective, Instructions AS instructions, Rules AS rules, Status AS status, Priority AS priority,
    Technologies AS technologies, Links AS links, Repositories AS repositories, ManagerAgentId AS managerAgentId, CreatedAt AS createdAt FROM core.Projects WHERE ProjectId = @p`, a);
  if (!pr.length) return null;
  const project = { ...pr[0], technologies: parse(pr[0].technologies), links: parse(pr[0].links), repositories: parse(pr[0].repositories) };
  const agents = await q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.Role AS role, a.Title AS title, a.Status AS status, a.Avatar AS avatar, a.ArchivedAt AS archivedAt,
    s.ExecutionStatus AS execution, s.ReadinessStatus AS readiness,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.AssignedAgentId = a.AgentId AND t.Status NOT IN (N'completed', N'cancelled')) AS openTasks
    FROM core.Agents a LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId WHERE a.ProjectId = @p AND a.IsDeleted = 0 ORDER BY a.Name`, a);
  const tasks = await q(pool, `SELECT TaskId AS taskId, Title AS title, Status AS status, Priority AS priority, AssignedAgentId AS agentId, Deadline AS deadline, ParentTaskId AS parentTaskId
    FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' ORDER BY UpdatedAt DESC`, a);
  const milestones = await q(pool, `SELECT m.MilestoneId AS milestoneId, m.Title AS title, m.Description AS description, m.DueDate AS dueDate, m.Status AS status,
    (SELECT COUNT(*) FROM work.Tasks t WHERE t.MilestoneId = m.MilestoneId) AS tasks, (SELECT COUNT(*) FROM work.Tasks t WHERE t.MilestoneId = m.MilestoneId AND t.Status = N'completed') AS done
    FROM core.ProjectMilestones m WHERE m.ProjectId = @p ORDER BY m.SortOrder, m.MilestoneId`, a);
  const decisions = await q(pool, `SELECT TOP 20 DecisionId AS decisionId, Decision AS decision, AgentId AS agentId, TaskId AS taskId, CreatedAt AS createdAt FROM memory.Decisions WHERE ProjectId = @p ORDER BY CreatedAt DESC`, a);
  const issues = await q(pool, `SELECT TOP 30 IssueId AS issueId, Title AS title, Status AS status, Resolution AS resolution, CreatedAt AS createdAt FROM memory.Issues WHERE ProjectId = @p ORDER BY IssueId DESC`, a);
  const knowledge = await q(pool, `SELECT TOP 40 KnowledgeId AS knowledgeId, Kind AS kind, Title AS title, Certainty AS certainty FROM memory.KnowledgeRecords WHERE ProjectId = @p ORDER BY UpdatedAt DESC`, a);
  const activity = await q(pool, `SELECT TOP 30 EventType AS type, Message AS message, CreatedAt AS createdAt FROM audit.ActivityEvents
    WHERE ProjectId = @p OR AgentId IN (SELECT AgentId FROM core.Agents WHERE ProjectId = @p) ORDER BY CreatedAt DESC`, a);
  return { project, agents, tasks, milestones, decisions, issues, knowledge, activity };
}

export async function upsertProject(pool: Pool, b: any) {
  const name = String(b.name || '').trim(); if (!name) throw new Bad('name-required');
  const id = b.projectId ? String(b.projectId) : `proj-${uid().slice(0, 8)}`;
  const status = ['active', 'paused', 'completed', 'archived'].includes(b.status) ? b.status : 'active';
  return inTx(pool, async (tx) => {
    if (b.managerAgentId) {
      const m = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a', { a: [T.id(), b.managerAgentId] });
      if (!m.length || String(m[0].ProjectId).toLowerCase() !== id.toLowerCase()) {
        if (b.projectId) throw new Bad('manager-must-belong-to-project');
      }
    }
    const p: Record<string, [any, any]> = {
      id: [T.str(100), id], name: [T.str(200), cut(name, 200)], d: [T.text(), b.description ?? null], o: [T.text(), b.objective ?? null], i: [T.text(), b.instructions ?? null], r: [T.text(), b.rules ?? null],
      st: [T.str(30), status], pr: [T.tiny(), b.priority == null ? null : Math.min(Math.max(Number(b.priority) || 0, 1), 4)], tech: [T.text(), json(arr(b.technologies))],
      test: [T.bit(), b.isTest == null ? null : (b.isTest ? 1 : 0)], links: [T.text(), json(arr(b.links))], repos: [T.text(), json(arr(b.repositories))], mgr: [T.id(), b.managerAgentId || null],
    };
    const exists = await q(tx, 'SELECT 1 AS x FROM core.Projects WHERE ProjectId = @id', { id: p.id });
    if (exists.length) {
      await q(tx, `UPDATE core.Projects SET Name = @name, Description = @d, Objective = @o, Instructions = @i, Rules = @r, Status = @st, Priority = @pr, Technologies = @tech, Links = @links,
        Repositories = @repos, ManagerAgentId = @mgr, IsTest = ISNULL(@test, IsTest), ArchivedAt = CASE WHEN @st = N'archived' THEN ISNULL(ArchivedAt, SYSUTCDATETIME()) ELSE NULL END, UpdatedAt = SYSUTCDATETIME() WHERE ProjectId = @id`, p);
    } else {
      await q(tx, `INSERT core.Projects (ProjectId, Name, Description, Objective, Instructions, Rules, Status, Priority, Technologies, Links, Repositories, ManagerAgentId, IsTest)
        VALUES (@id, @name, @d, @o, @i, @r, @st, @pr, @tech, @links, @repos, @mgr, ISNULL(@test, 0))`, p);
    }
    await audit(tx, { projectId: id, type: exists.length ? 'project.updated' : 'project.created', message: name });
    return { projectId: id };
  });
}

export async function upsertMilestone(pool: Pool | Tx, b: any) {
  if (!b.projectId || !String(b.title || '').trim()) throw new Bad('projectId-and-title-required');
  const p: Record<string, [any, any]> = { p: [T.str(100), b.projectId], t: [T.str(300), cut(String(b.title).trim(), 300)], d: [T.text(), b.description ?? null], due: [T.time(), toDate(b.dueDate)], st: [T.str(20), ['open', 'done'].includes(b.status) ? b.status : 'open'], id: [T.big(), b.milestoneId || null] };
  if (b.milestoneId) await q(pool, `UPDATE core.ProjectMilestones SET Title = @t, Description = @d, DueDate = @due, Status = @st WHERE MilestoneId = @id AND ProjectId = @p`, p);
  else await q(pool, `INSERT core.ProjectMilestones (ProjectId, Title, Description, DueDate, Status, SortOrder) VALUES (@p, @t, @d, @due, @st, (SELECT ISNULL(MAX(SortOrder), 0) + 1 FROM core.ProjectMilestones WHERE ProjectId = @p))`, p);
  return { ok: true };
}

// ---------------- agents ----------------
export async function agentsList(pool: Pool) {
  return q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.ProjectId AS projectId, p.Name AS projectName, a.Role AS role, a.Title AS title, a.Avatar AS avatar, a.Status AS status, a.ArchivedAt AS archivedAt,
    s.ExecutionStatus AS execution, s.ReadinessStatus AS readiness, s.ReadinessReason AS readinessReason, a.ReviewReason AS reviewReason
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId WHERE a.IsDeleted = 0 ORDER BY p.Name, a.Name`);
}

export async function agentProfileFields(pool: Pool, agentId: string) {
  const r = await q(pool, `SELECT Title AS title, Specialty AS specialty, Role AS role, Instructions AS instructions, SupervisorId AS supervisorId, Skills AS skills, Permissions AS permissions, Avatar AS avatar, ArchivedAt AS archivedAt
    FROM core.Agents WHERE AgentId = @a`, { a: [T.id(), agentId] });
  return r.length ? { ...r[0], skills: parse(r[0].skills), permissions: parse(r[0].permissions) } : null;
}

export async function setAgentProfile(pool: Pool, b: any) {
  if (!b.agentId) throw new Bad('agentId-required');
  if (b.role && !AGENT_ROLES.includes(b.role)) throw new Bad('invalid-role');
  return inTx(pool, async (tx) => {
    const a = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a', { a: [T.id(), b.agentId] });
    if (!a.length) throw new Bad('agent-not-found');
    if (b.supervisorId) {
      const s = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @s', { s: [T.id(), b.supervisorId] });
      if (!s.length || String(s[0].ProjectId).toLowerCase() !== String(a[0].ProjectId).toLowerCase() || b.supervisorId === b.agentId) throw new Bad('supervisor-must-be-another-agent-of-same-project');
    }
    await q(tx, `UPDATE core.Agents SET Title = @t, Specialty = @sp, Role = @r, Instructions = @i, SupervisorId = @s, Skills = @sk, Permissions = @pm, Avatar = @av, UpdatedAt = SYSUTCDATETIME() WHERE AgentId = @a`,
      { a: [T.id(), b.agentId], t: [T.str(100), cut(b.title, 100)], sp: [T.str(200), cut(b.specialty, 200)], r: [T.str(30), b.role || null], i: [T.text(), b.instructions ?? null], s: [T.id(), b.supervisorId || null], sk: [T.text(), json(arr(b.skills))], pm: [T.text(), json(arr(b.permissions))], av: [T.str(16), cut(b.avatar, 16)] });
    if (b.role === 'project-manager') await q(tx, 'UPDATE core.Projects SET ManagerAgentId = @a WHERE ProjectId = @p', { a: [T.id(), b.agentId], p: [T.str(100), a[0].ProjectId] });
    await audit(tx, { agentId: b.agentId, projectId: a[0].ProjectId, type: 'agent.profile.updated', message: `role=${b.role || '-'}` });
    return { ok: true };
  });
}

/** Move an agent to another project. History (conversations, messages, runs, checkpoints) stays attached to the agent. */
export async function moveAgent(pool: Pool, b: any) {
  if (!b.agentId || !b.projectId) throw new Bad('agentId-and-projectId-required');
  return inTx(pool, async (tx) => {
    const a = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a', { a: [T.id(), b.agentId] });
    if (!a.length) throw new Bad('agent-not-found');
    const p = await q(tx, 'SELECT Status FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), b.projectId] });
    if (!p.length || p[0].Status === 'archived') throw new Bad('project-not-available');
    const from = a[0].ProjectId;
    if (String(from).toLowerCase() === String(b.projectId).toLowerCase()) return { ok: true, unchanged: true };
    const open = await q(tx, `SELECT TaskId FROM work.Tasks WHERE AssignedAgentId = @a AND Origin = N'ui' AND Status NOT IN (N'completed', N'cancelled')`, { a: [T.id(), b.agentId] });
    if (open.length && !b.force) throw new Bad('agent-has-open-tasks');
    for (const t of open) {
      await q(tx, `UPDATE work.Tasks SET AssignedAgentId = NULL, Status = N'pending', UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t`, { t: [T.str(150), t.TaskId] });
      await q(tx, `INSERT work.TaskEvents (TaskId, Kind, Message) VALUES (@t, N'unassigned', N'agent moved to another project')`, { t: [T.str(150), t.TaskId] });
    }
    await q(tx, `UPDATE core.Agents SET ProjectId = @p, SupervisorId = CASE WHEN SupervisorId IN (SELECT AgentId FROM core.Agents WHERE ProjectId = @p) THEN SupervisorId ELSE NULL END, UpdatedAt = SYSUTCDATETIME() WHERE AgentId = @a`, { a: [T.id(), b.agentId], p: [T.str(100), b.projectId] });
    await q(tx, `UPDATE core.Projects SET ManagerAgentId = NULL WHERE ProjectId = @from AND ManagerAgentId = @a`, { from: [T.str(100), from], a: [T.id(), b.agentId] });
    await q(tx, `UPDATE core.Agents SET SupervisorId = NULL WHERE SupervisorId = @a AND ProjectId <> @p`, { a: [T.id(), b.agentId], p: [T.str(100), b.projectId] });
    await audit(tx, { agentId: b.agentId, projectId: b.projectId, type: 'agent.moved', message: `from ${from} to ${b.projectId}` });
    return { ok: true, unassignedTasks: open.length };
  });
}

export async function archiveAgent(pool: Pool, b: any) {
  await q(pool, `UPDATE core.Agents SET ArchivedAt = CASE WHEN @x = 1 THEN SYSUTCDATETIME() ELSE NULL END, UpdatedAt = SYSUTCDATETIME() WHERE AgentId = @a`, { a: [T.id(), b.agentId], x: [T.bit(), b.archived === false ? 0 : 1] });
  await audit(pool, { agentId: b.agentId, type: b.archived === false ? 'agent.unarchived' : 'agent.archived', message: '' });
  return { ok: true };
}

// ---------------- decisions, issues, knowledge ----------------
export async function addDecision(pool: Pool, b: any) {
  if (!String(b.decision || '').trim()) throw new Bad('decision-required');
  await q(pool, `INSERT memory.Decisions (DecisionId, ProjectId, TaskId, AgentId, Decision, CreatedAt) VALUES (@id, @p, @t, @a, @d, SYSUTCDATETIME())`,
    { id: [T.str(150), `ui:${uid()}`], p: [T.str(100), b.projectId || null], t: [T.str(150), b.taskId || null], a: [T.id(), b.agentId || null], d: [T.text(), String(b.decision).trim()] });
  return { ok: true };
}

export async function upsertIssue(pool: Pool, b: any) {
  if (b.issueId) {
    const done = b.status === 'resolved';
    await q(pool, `UPDATE memory.Issues SET Status = @s, Resolution = ISNULL(@r, Resolution), ResolvedAt = CASE WHEN @s = N'resolved' THEN SYSUTCDATETIME() ELSE NULL END WHERE IssueId = @id`,
      { id: [T.big(), b.issueId], s: [T.str(15), done ? 'resolved' : 'open'], r: [T.text(), b.resolution ?? null] });
    return { ok: true };
  }
  if (!String(b.title || '').trim()) throw new Bad('title-required');
  await q(pool, `INSERT memory.Issues (ProjectId, AgentId, TaskId, Title, Description) VALUES (@p, @a, @t, @ti, @d)`,
    { p: [T.str(100), b.projectId || null], a: [T.id(), b.agentId || null], t: [T.str(150), b.taskId || null], ti: [T.str(400), cut(String(b.title).trim(), 400)], d: [T.text(), b.description ?? null] });
  return { ok: true };
}

export async function upsertKnowledge(pool: Pool | Tx, b: any) {
  const kind = ['rule', 'fact', 'solution', 'lesson'].includes(b.kind) ? b.kind : 'fact';
  const title = String(b.title || '').trim(), body = String(b.body || '').trim();
  if (!title || !body) throw new Bad('title-and-body-required');
  const cert = b.certainty === 'confirmed' ? 'confirmed' : 'assumed';
  const p: Record<string, [any, any]> = { id: [T.big(), b.knowledgeId || null], p: [T.str(100), b.projectId || null], a: [T.id(), b.agentId || null], k: [T.str(20), kind], t: [T.str(300), cut(title, 300)], b: [T.text(), body], c: [T.str(10), cert], s: [T.str(300), cut(b.source, 300)] };
  // no duplicates: same project + agent + kind + title updates the existing record
  const hit = await q(pool, `SELECT TOP 1 KnowledgeId FROM memory.KnowledgeRecords WHERE (@id IS NOT NULL AND KnowledgeId = @id) OR (@id IS NULL AND ISNULL(ProjectId, N'') = ISNULL(@p, N'') AND ISNULL(AgentId, N'') = ISNULL(@a, N'') AND Kind = @k AND Title = @t)`, p);
  if (hit.length) {
    await q(pool, `UPDATE memory.KnowledgeRecords SET Kind = @k, Title = @t, Body = @b, Certainty = @c, Source = @s, UpdatedAt = SYSUTCDATETIME() WHERE KnowledgeId = ${Number(hit[0].KnowledgeId)}`, p);
    return { ok: true, updated: true };
  }
  await q(pool, `INSERT memory.KnowledgeRecords (ProjectId, AgentId, Kind, Title, Body, Certainty, Source) VALUES (@p, @a, @k, @t, @b, @c, @s)`, p);
  return { ok: true, updated: false };
}

export async function knowledgeList(pool: Pool, { projectId = null as string | null, agentId = null as string | null, text = '' } = {}) {
  const like = text ? '%' + text.replace(/[\\%_\[]/g, (c) => '\\' + c) + '%' : null;
  return q(pool, `SELECT TOP 200 KnowledgeId AS knowledgeId, ProjectId AS projectId, AgentId AS agentId, Kind AS kind, Title AS title, Body AS body, Certainty AS certainty, Source AS source, UpdatedAt AS updatedAt
    FROM memory.KnowledgeRecords WHERE (@p IS NULL OR ProjectId = @p) AND (@a IS NULL OR AgentId = @a) AND (@l IS NULL OR Title LIKE @l ESCAPE '\\' OR Body LIKE @l ESCAPE '\\') ORDER BY UpdatedAt DESC`,
  { p: [T.str(100), projectId], a: [T.id(), agentId], l: [T.str(220), like] });
}

/** Remove a wrongly entered decision / knowledge record / issue (user-initiated, audited). */
export async function removeRecord(pool: Pool, b: any) {
  const tbl: Record<string, [string, string, any]> = { decision: ['memory.Decisions', 'DecisionId', T.str(150)], knowledge: ['memory.KnowledgeRecords', 'KnowledgeId', T.big()], issue: ['memory.Issues', 'IssueId', T.big()] };
  const t = tbl[String(b.kind)];
  if (!t) throw new Bad('invalid-kind');
  const r = await q(pool, `DELETE ${t[0]} OUTPUT DELETED.ProjectId WHERE ${t[1]} = @id`, { id: [t[2], b.id] });
  if (!r.length) throw new Bad('record-not-found');
  await audit(pool, { projectId: r[0].ProjectId, type: `${b.kind}.removed`, message: String(b.id) });
  return { ok: true };
}
