// Collaboration: agent messages/requests, meetings with decisions + action items, task transfers, role notifications, Virtual Office data.
import { Pool, Tx, inTx, q, T, cut } from './db';
import { Bad, addDecision, audit } from './manage';
import { saveTask } from './tasks';

const REVIEW_ROLES = ['reviewer', 'supervisor', 'project-manager', 'owner'];
export const MSG_KINDS = ['message', 'request', 'question', 'handoff', 'decision', 'review'];

/** Role-based review gate: a reviewing agent must belong to the project and hold a reviewing role (null reviewer = the human owner). */
export async function checkReviewer(tx: Pool | Tx, reviewerId: string | null, projectId: string) {
  if (!reviewerId) return;
  const r = await q(tx, 'SELECT ProjectId, Role, ArchivedAt FROM core.Agents WHERE AgentId = @a AND IsDeleted = 0', { a: [T.id(), reviewerId] });
  if (!r.length || r[0].ArchivedAt || String(r[0].ProjectId).toLowerCase() !== projectId.toLowerCase()) throw new Bad('reviewer-must-be-an-active-agent-of-the-project');
  if (!REVIEW_ROLES.includes(r[0].Role)) throw new Bad('reviewer-role-required');
}

/** Who should look at a task that needs review: its supervisor, else a reviewer, else the project manager. null = the owner. */
export async function reviewerFor(tx: Pool | Tx, taskId: string): Promise<string | null> {
  const t = await q(tx, 'SELECT ProjectId, SupervisorId, AssignedAgentId FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), taskId] });
  if (!t.length) return null;
  if (t[0].SupervisorId) return t[0].SupervisorId;
  const rows = await q(tx, `SELECT TOP 1 AgentId FROM core.Agents WHERE ProjectId = @p AND IsDeleted = 0 AND ArchivedAt IS NULL AND AgentId <> ISNULL(@x, N'') AND Role IN (N'reviewer', N'supervisor')
    ORDER BY CASE Role WHEN N'reviewer' THEN 0 ELSE 1 END`, { p: [T.str(100), t[0].ProjectId], x: [T.id(), t[0].AssignedAgentId] });
  if (rows.length) return rows[0].AgentId;
  const m = await q(tx, 'SELECT ManagerAgentId FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), t[0].ProjectId] });
  return m[0]?.ManagerAgentId && m[0].ManagerAgentId !== t[0].AssignedAgentId ? m[0].ManagerAgentId : null;
}

export async function notify(tx: Pool | Tx, m: { projectId: string; from?: string | null; to?: string | null; taskId?: string | null; kind?: string; body: string; auto?: boolean }) {
  const r = await q(tx, `INSERT collab.AgentMessages (ProjectId, FromAgentId, ToAgentId, TaskId, Kind, Body, Auto) OUTPUT INSERTED.MessageId VALUES (@p, @f, @to, @t, @k, @b, @au)`,
    { p: [T.str(100), m.projectId], f: [T.id(), m.from || null], to: [T.id(), m.to || null], t: [T.str(150), m.taskId || null], k: [T.str(20), m.kind || 'message'], b: [T.text(), String(m.body).slice(0, 8000)], au: [T.bit(), m.auto ? 1 : 0] });
  return Number(r[0].MessageId);
}

async function agentProject(tx: Pool | Tx, agentId: string | null) {
  if (!agentId) return null;
  const r = await q(tx, 'SELECT ProjectId FROM core.Agents WHERE AgentId = @a AND IsDeleted = 0 AND ArchivedAt IS NULL', { a: [T.id(), agentId] });
  if (!r.length) throw new Bad('agent-not-available');
  return String(r[0].ProjectId);
}

export async function sendMessage(pool: Pool, b: any) {
  if (!String(b.body || '').trim()) throw new Bad('body-required');
  const kind = b.kind || 'message';
  if (!MSG_KINDS.includes(kind)) throw new Bad('invalid-kind');
  const pf = await agentProject(pool, b.fromAgentId || null), pt = await agentProject(pool, b.toAgentId || null);
  const projectId = String(b.projectId || pf || pt || '');
  if (!projectId) throw new Bad('project-required');
  for (const p of [pf, pt]) if (p && p.toLowerCase() !== projectId.toLowerCase()) throw new Bad('agents-must-share-the-project');
  if (b.taskId) {
    const t = await q(pool, 'SELECT ProjectId FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), b.taskId] });
    if (!t.length || String(t[0].ProjectId).toLowerCase() !== projectId.toLowerCase()) throw new Bad('task-not-in-project');
  }
  return { messageId: await notify(pool, { projectId, from: b.fromAgentId, to: b.toAgentId, taskId: b.taskId, kind, body: b.body }) };
}

export async function resolveMessage(pool: Pool, b: any) {
  const st = b.status === 'open' ? 'open' : 'resolved';
  await q(pool, `UPDATE collab.AgentMessages SET Status = @s, ResolvedAt = CASE WHEN @s = N'resolved' THEN SYSUTCDATETIME() ELSE NULL END WHERE MessageId = @m`, { m: [T.big(), b.messageId], s: [T.str(20), st] });
  return { ok: true };
}

export async function messagesList(pool: Pool, f: { projectId?: string | null; agentId?: string | null; status?: string | null; owner?: boolean }) {
  return q(pool, `SELECT TOP 200 m.MessageId AS messageId, m.ProjectId AS projectId, m.FromAgentId AS fromId, fa.Name AS fromName, m.ToAgentId AS toId, ta.Name AS toName, m.TaskId AS taskId, tk.Title AS taskTitle,
      m.Kind AS kind, m.Body AS body, m.Status AS status, m.Auto AS auto, m.CreatedAt AS createdAt
    FROM collab.AgentMessages m LEFT JOIN core.Agents fa ON fa.AgentId = m.FromAgentId LEFT JOIN core.Agents ta ON ta.AgentId = m.ToAgentId LEFT JOIN work.Tasks tk ON tk.TaskId = m.TaskId
    WHERE (@p IS NULL OR m.ProjectId = @p) AND (@a IS NULL OR m.ToAgentId = @a OR m.FromAgentId = @a) AND (@s IS NULL OR m.Status = @s) AND (@o = 0 OR m.ToAgentId IS NULL)
    ORDER BY m.MessageId DESC`, { p: [T.str(100), f.projectId || null], a: [T.id(), f.agentId || null], s: [T.str(20), f.status || null], o: [T.bit(), f.owner ? 1 : 0] });
}

// ---------------- task transfer ----------------
export async function transferTask(pool: Pool, b: any) {
  return inTx(pool, async (tx) => {
    const t = await q(tx, 'SELECT ProjectId, Status, AssignedAgentId, Title FROM work.Tasks WHERE TaskId = @t AND Origin = N\'ui\'', { t: [T.str(150), b.taskId] });
    if (!t.length) throw new Bad('task-not-found');
    if (['completed', 'cancelled', 'approved'].includes(t[0].Status)) throw new Bad('task-not-transferable');
    if (!b.toAgentId || b.toAgentId === t[0].AssignedAgentId) throw new Bad('choose-a-different-agent');
    const to = await q(tx, 'SELECT ProjectId, Name, ArchivedAt FROM core.Agents WHERE AgentId = @a AND IsDeleted = 0', { a: [T.id(), b.toAgentId] });
    if (!to.length || to[0].ArchivedAt || String(to[0].ProjectId).toLowerCase() !== String(t[0].ProjectId).toLowerCase()) throw new Bad('assignee-must-be-an-active-agent-of-the-project');
    // hand-off context: the previous agent's latest checkpoint and the task's current state travel with the task
    let ctx = '';
    if (t[0].AssignedAgentId) {
      const cp = await q(tx, 'SELECT TOP 1 Summary, NextAction FROM memory.AgentCheckpoints WHERE AgentId = @a ORDER BY CreatedAt DESC', { a: [T.id(), t[0].AssignedAgentId] });
      if (cp.length) ctx = [cp[0].Summary, cp[0].NextAction && `الخطوة التالية: ${cp[0].NextAction}`].filter(Boolean).join('\n');
    }
    const crit = await q(tx, `SELECT Text, State FROM work.AcceptanceCriteria WHERE TaskId = @t`, { t: [T.str(150), b.taskId] });
    const handoff = [`تسليم تاسك: ${t[0].Title}`, b.note, ctx && `آخر نقطة عند المسؤول السابق:\n${ctx}`, crit.length ? `شروط القبول:\n${crit.map((c: any) => `- [${c.State === 'verified' ? 'x' : ' '}] ${c.Text}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
    await q(tx, `UPDATE work.ExecutionRequests SET Status = N'cancelled' WHERE TaskId = @t AND Status = N'prepared'`, { t: [T.str(150), b.taskId] });
    const newStatus = ['in-progress', 'waiting', 'blocked', 'changes-requested'].includes(t[0].Status) ? 'assigned' : (t[0].Status === 'needs-review' ? 'needs-review' : 'assigned');
    await q(tx, `UPDATE work.Tasks SET AssignedAgentId = @a, Status = @s, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t`, { t: [T.str(150), b.taskId], a: [T.id(), b.toAgentId], s: [T.str(40), newStatus] });
    await q(tx, 'INSERT work.TaskTransfers (TaskId, FromAgentId, ToAgentId, Reason, Handoff) VALUES (@t, @f, @to, @r, @h)', { t: [T.str(150), b.taskId], f: [T.id(), t[0].AssignedAgentId], to: [T.id(), b.toAgentId], r: [T.str(1000), cut(b.reason, 1000)], h: [T.text(), handoff] });
    await q(tx, `INSERT work.TaskEvents (TaskId, Kind, FromStatus, ToStatus, Message, ActorId) VALUES (@t, N'transfer', @f, @s, @m, @a)`, { t: [T.str(150), b.taskId], f: [T.str(40), t[0].Status], s: [T.str(40), newStatus], m: [T.str(1000), `→ ${to[0].Name}${b.reason ? `: ${b.reason}` : ''}`], a: [T.id(), t[0].AssignedAgentId] });
    await notify(tx, { projectId: t[0].ProjectId, from: t[0].AssignedAgentId, to: b.toAgentId, taskId: b.taskId, kind: 'handoff', body: handoff, auto: true });
    await audit(tx, { projectId: t[0].ProjectId, agentId: b.toAgentId, taskId: b.taskId, type: 'task.transferred', message: `${t[0].Title} → ${to[0].Name}` });
    return { ok: true, status: newStatus };
  });
}

// ---------------- meetings ----------------
export async function saveMeeting(pool: Pool, b: any) {
  const title = String(b.title || '').trim(); if (!title) throw new Bad('title-required');
  return inTx(pool, async (tx) => {
    const p = await q(tx, 'SELECT Status FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), b.projectId] });
    if (!p.length || p[0].Status === 'archived') throw new Bad('project-not-available');
    const ids: string[] = Array.isArray(b.participantIds) ? b.participantIds : [];
    for (const a of ids) { const pr = await agentProject(tx, a); if (String(pr).toLowerCase() !== String(b.projectId).toLowerCase()) throw new Bad('agents-must-share-the-project'); }
    const r = await q(tx, `INSERT collab.Meetings (ProjectId, Title, Agenda, ScheduledAt) OUTPUT INSERTED.MeetingId VALUES (@p, @t, @a, @s)`,
      { p: [T.str(100), b.projectId], t: [T.str(300), title], a: [T.text(), b.agenda ?? null], s: [T.time(), b.scheduledAt ? new Date(b.scheduledAt) : null] });
    const id = Number(r[0].MeetingId);
    for (const a of new Set(ids)) await q(tx, 'INSERT collab.MeetingParticipants (MeetingId, AgentId) VALUES (@m, @a)', { m: [T.big(), id], a: [T.id(), a] });
    return { meetingId: id };
  });
}

export async function meetingsList(pool: Pool, projectId: string | null) {
  return q(pool, `SELECT m.MeetingId AS meetingId, m.ProjectId AS projectId, m.Title AS title, m.Status AS status, m.ScheduledAt AS scheduledAt, m.HeldAt AS heldAt,
    (SELECT COUNT(*) FROM collab.MeetingParticipants x WHERE x.MeetingId = m.MeetingId) AS participants, (SELECT COUNT(*) FROM collab.MeetingItems i WHERE i.MeetingId = m.MeetingId AND i.Kind = N'decision') AS decisions,
    (SELECT COUNT(*) FROM collab.MeetingItems i WHERE i.MeetingId = m.MeetingId AND i.Kind = N'action') AS actions
    FROM collab.Meetings m WHERE (@p IS NULL OR m.ProjectId = @p) ORDER BY m.MeetingId DESC`, { p: [T.str(100), projectId] });
}

export async function meetingDetail(pool: Pool, id: number) {
  const m = await q(pool, 'SELECT MeetingId AS meetingId, ProjectId AS projectId, Title AS title, Agenda AS agenda, Status AS status, ScheduledAt AS scheduledAt, HeldAt AS heldAt, Summary AS summary FROM collab.Meetings WHERE MeetingId = @m', { m: [T.big(), id] });
  if (!m.length) return null;
  const k = { m: [T.big(), id] as [any, any] };
  return { meeting: m[0],
    participants: await q(pool, 'SELECT a.AgentId AS agentId, a.Name AS name, a.Role AS role FROM collab.MeetingParticipants x JOIN core.Agents a ON a.AgentId = x.AgentId WHERE x.MeetingId = @m', k),
    items: await q(pool, `SELECT i.ItemId AS itemId, i.Kind AS kind, i.Body AS body, i.TaskId AS taskId, t.Title AS taskTitle, i.CreatedAt AS createdAt FROM collab.MeetingItems i LEFT JOIN work.Tasks t ON t.TaskId = i.TaskId WHERE i.MeetingId = @m ORDER BY i.ItemId`, k) };
}

/** note | decision (stored as a project decision) | action (creates a real task, optionally assigned). */
export async function addMeetingItem(pool: Pool, b: any) {
  if (!['note', 'decision', 'action'].includes(b.kind) || !String(b.body || '').trim()) throw new Bad('kind-and-body-required');
  const m = await q(pool, 'SELECT ProjectId, Status FROM collab.Meetings WHERE MeetingId = @m', { m: [T.big(), b.meetingId] });
  if (!m.length) throw new Bad('meeting-not-found');
  if (m[0].Status === 'cancelled') throw new Bad('meeting-cancelled');
  let taskId: string | null = null, decisionId: string | null = null;
  if (b.kind === 'decision') {
    await addDecision(pool, { projectId: m[0].ProjectId, decision: `[اجتماع #${b.meetingId}] ${String(b.body).trim()}` });
    decisionId = (await q(pool, 'SELECT TOP 1 DecisionId FROM memory.Decisions WHERE ProjectId = @p ORDER BY CreatedAt DESC', { p: [T.str(100), m[0].ProjectId] }))[0]?.DecisionId || null;
  } else if (b.kind === 'action') {
    const t: any = await saveTask(pool, { projectId: m[0].ProjectId, title: String(b.body).trim().slice(0, 200), description: `من اجتماع #${b.meetingId}`, assignedAgentId: b.assigneeId || null, deadline: b.deadline || null });
    taskId = t.taskId;
    if (b.assigneeId) await notify(pool, { projectId: m[0].ProjectId, to: b.assigneeId, taskId, kind: 'request', body: `مهمة من اجتماع #${b.meetingId}: ${b.body}`, auto: true });
  }
  await q(pool, 'INSERT collab.MeetingItems (MeetingId, Kind, Body, TaskId, DecisionId) VALUES (@m, @k, @b, @t, @d)', { m: [T.big(), b.meetingId], k: [T.str(20), b.kind], b: [T.text(), String(b.body).trim()], t: [T.str(150), taskId], d: [T.str(150), decisionId] });
  return { ok: true, taskId };
}

export async function closeMeeting(pool: Pool, b: any) {
  const r = await q(pool, `UPDATE collab.Meetings SET Status = CASE WHEN @c = 1 THEN N'cancelled' ELSE N'held' END, HeldAt = CASE WHEN @c = 1 THEN NULL ELSE SYSUTCDATETIME() END, Summary = @s OUTPUT INSERTED.ProjectId, INSERTED.Title
    WHERE MeetingId = @m AND Status = N'planned'`, { m: [T.big(), b.meetingId], s: [T.text(), b.summary ?? null], c: [T.bit(), b.cancel ? 1 : 0] });
  if (!r.length) throw new Bad('meeting-not-open');
  if (!b.cancel && String(b.summary || '').trim()) {
    await q(pool, `INSERT memory.KnowledgeRecords (ProjectId, Kind, Title, Body, Certainty, Source) SELECT @p, N'lesson', @t, @b, N'confirmed', N'meeting' WHERE NOT EXISTS (SELECT 1 FROM memory.KnowledgeRecords WHERE ProjectId = @p AND Title = @t)`,
      { p: [T.str(100), r[0].ProjectId], t: [T.str(300), cut(`ملخص اجتماع: ${r[0].Title}`, 300)], b: [T.text(), String(b.summary).trim()] });
  }
  return { ok: true };
}

// ---------------- Virtual Office (all from the real database) ----------------
export async function office(pool: Pool) {
  const agents = await q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.ProjectId AS projectId, a.Role AS role, a.Title AS title, a.Avatar AS avatar, a.ReviewReason AS reviewReason,
      ISNULL(s.ConnectionStatus, a.Status) AS connection, s.ExecutionStatus AS execution, s.ReadinessStatus AS readiness,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.AssignedAgentId = a.AgentId AND t.Origin = N'ui' AND t.Status NOT IN (N'completed', N'cancelled')) AS openTasks,
      (SELECT TOP 1 t.Title FROM work.Tasks t WHERE t.AssignedAgentId = a.AgentId AND t.Origin = N'ui' AND t.Status IN (N'in-progress', N'assigned', N'changes-requested') ORDER BY CASE t.Status WHEN N'in-progress' THEN 0 ELSE 1 END, t.UpdatedAt DESC) AS currentTask,
      (SELECT TOP 1 t.TaskId FROM work.Tasks t WHERE t.AssignedAgentId = a.AgentId AND t.Origin = N'ui' AND t.Status IN (N'in-progress', N'assigned', N'changes-requested') ORDER BY CASE t.Status WHEN N'in-progress' THEN 0 ELSE 1 END, t.UpdatedAt DESC) AS currentTaskId,
      (SELECT COUNT(*) FROM collab.AgentMessages m WHERE m.ToAgentId = a.AgentId AND m.Status = N'open') AS openMessages,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.AssignedAgentId = a.AgentId AND t.Origin = N'ui' AND t.Status = N'blocked') AS blocked
    FROM core.Agents a LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId WHERE a.IsDeleted = 0 AND a.ArchivedAt IS NULL ORDER BY a.Name`);
  const projects = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name, p.Status AS status, p.ManagerAgentId AS managerAgentId,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui' AND t.Status NOT IN (N'completed', N'cancelled')) AS openTasks,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui' AND t.Status = N'completed') AS done,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId AND t.Origin = N'ui') AS tasks,
      (SELECT COUNT(*) FROM collab.Meetings m WHERE m.ProjectId = p.ProjectId AND m.Status = N'planned') AS plannedMeetings
    FROM core.Projects p WHERE p.IsMock = 0 AND p.IsTest = 0 AND p.Status <> N'archived' ORDER BY p.Name`);
  return { projects, agents };
}
