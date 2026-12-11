// Task management: fields, dependencies, acceptance criteria, evidence, independent review, execution requests.
import crypto from 'node:crypto';
import { Pool, Tx, inTx, q, T, toDate, cut } from './db';
import { Bad, audit } from './manage';
import { checkReviewer, reviewerFor, notify } from './collab';
import { confirmCommit } from './github';

export const TASK_STATUSES = ['backlog', 'pending', 'ready', 'assigned', 'in-progress', 'waiting', 'blocked', 'needs-review', 'changes-requested', 'approved', 'completed', 'cancelled'];
const OPEN = TASK_STATUSES.filter((s) => s !== 'completed' && s !== 'cancelled');
type P = Record<string, [any, any]>;
const uid = () => crypto.randomUUID();

async function logTask(tx: Pool | Tx, taskId: string, kind: string, message: string | null, from: string | null = null, to: string | null = null, actor: string | null = null) {
  await q(tx, `INSERT work.TaskEvents (TaskId, Kind, FromStatus, ToStatus, Message, ActorId) VALUES (@t, @k, @f, @to, @m, @a)`,
    { t: [T.str(150), taskId], k: [T.str(30), kind], f: [T.str(40), from], to: [T.str(40), to], m: [T.str(1000), cut(message, 1000)], a: [T.id(), actor] });
}

const TASK_COLS = `t.TaskId AS taskId, t.ProjectId AS projectId, t.ParentTaskId AS parentTaskId, t.Title AS title, t.Description AS description, t.Objective AS objective, t.Status AS status, t.Priority AS priority,
  t.AssignedAgentId AS agentId, a.Name AS agentName, t.SupervisorId AS supervisorId, t.Deadline AS deadline, t.NextAction AS nextAction, t.MilestoneId AS milestoneId, t.PlanId AS planId, t.StartedAt AS startedAt, t.CompletedAt AS completedAt, t.CreatedAt AS createdAt, t.UpdatedAt AS updatedAt,
  (SELECT COUNT(*) FROM work.AcceptanceCriteria c WHERE c.TaskId = t.TaskId) AS criteriaTotal,
  (SELECT COUNT(*) FROM work.AcceptanceCriteria c WHERE c.TaskId = t.TaskId AND c.State = N'verified') AS criteriaVerified,
  (SELECT COUNT(*) FROM work.TaskDependencies d JOIN work.Tasks x ON x.TaskId = d.DependsOnTaskId WHERE d.TaskId = t.TaskId AND x.Status <> N'completed') AS openDependencies`;

export async function tasksList(pool: Pool, f: { projectId?: string | null; agentId?: string | null; status?: string | null; text?: string | null } = {}) {
  const like = f.text ? '%' + f.text.replace(/[\\%_\[]/g, (c) => '\\' + c) + '%' : null;
  const rows = await q(pool, `SELECT TOP 500 ${TASK_COLS} FROM work.Tasks t LEFT JOIN core.Agents a ON a.AgentId = t.AssignedAgentId
    WHERE t.Origin = N'ui' AND (@p IS NULL OR t.ProjectId = @p) AND (@a IS NULL OR t.AssignedAgentId = @a) AND (@s IS NULL OR t.Status = @s) AND (@l IS NULL OR t.Title LIKE @l ESCAPE '\\' OR t.Description LIKE @l ESCAPE '\\')
    ORDER BY CASE WHEN t.Status IN (N'completed', N'cancelled') THEN 1 ELSE 0 END, ISNULL(t.Priority, 9), t.UpdatedAt DESC`,
  { p: [T.str(100), f.projectId || null], a: [T.id(), f.agentId || null], s: [T.str(40), f.status || null], l: [T.str(220), like] });
  return rows.map(withProgress);
}
const withProgress = (r: any) => ({ ...r, progress: r.criteriaTotal ? Math.round((r.criteriaVerified / r.criteriaTotal) * 100) : null });

export async function taskDetail(pool: Pool, id: string) {
  const t = await q(pool, `SELECT ${TASK_COLS} FROM work.Tasks t LEFT JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE t.TaskId = @t`, { t: [T.str(150), id] });
  if (!t.length) return null;
  const k: P = { t: [T.str(150), id] };
  return {
    task: withProgress(t[0]),
    criteria: await q(pool, `SELECT CriterionId AS criterionId, Text AS text, State AS state, Evidence AS evidence, VerifiedAt AS verifiedAt FROM work.AcceptanceCriteria WHERE TaskId = @t ORDER BY CriterionId`, k),
    dependencies: await q(pool, `SELECT d.DependsOnTaskId AS taskId, x.Title AS title, x.Status AS status FROM work.TaskDependencies d JOIN work.Tasks x ON x.TaskId = d.DependsOnTaskId WHERE d.TaskId = @t`, k),
    subtasks: (await q(pool, `SELECT ${TASK_COLS} FROM work.Tasks t LEFT JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE t.ParentTaskId = @t ORDER BY t.CreatedAt`, k)).map(withProgress),
    links: await q(pool, `SELECT LinkId AS linkId, LinkType AS type, Ref AS ref, Note AS note, Confirmed AS confirmed, CreatedAt AS createdAt FROM work.TaskLinks WHERE TaskId = @t ORDER BY LinkId`, k),
    reviews: await q(pool, `SELECT Decision AS decision, Notes AS notes, ReviewerId AS reviewerId, CreatedAt AS createdAt FROM work.TaskReviews WHERE TaskId = @t ORDER BY ReviewId DESC`, k),
    events: await q(pool, `SELECT TOP 60 Kind AS kind, FromStatus AS fromStatus, ToStatus AS toStatus, Message AS message, CreatedAt AS createdAt FROM work.TaskEvents WHERE TaskId = @t ORDER BY EventId DESC`, k),
    runs: await q(pool, `SELECT TOP 20 RequestId AS requestId, Status AS status, CreatedAt AS createdAt, SentAt AS sentAt FROM work.ExecutionRequests WHERE TaskId = @t ORDER BY RequestId DESC`, k),
  };
}

async function wouldCycle(tx: Tx, taskId: string, dependsOn: string): Promise<boolean> {
  const seen = new Set<string>(); const stack = [dependsOn];
  while (stack.length) {
    const cur = stack.pop()!; if (cur === taskId) return true; if (seen.has(cur)) continue; seen.add(cur);
    for (const r of await q(tx, 'SELECT DependsOnTaskId FROM work.TaskDependencies WHERE TaskId = @t', { t: [T.str(150), cur] })) stack.push(r.DependsOnTaskId);
  }
  return false;
}

async function checkAgentInProject(tx: Tx, agentId: string | null, projectId: string, what: string) {
  if (!agentId) return;
  const a = await q(tx, 'SELECT ProjectId, ArchivedAt FROM core.Agents WHERE AgentId = @a', { a: [T.id(), agentId] });
  if (!a.length || String(a[0].ProjectId).toLowerCase() !== projectId.toLowerCase() || a[0].ArchivedAt) throw new Bad(`${what}-must-be-an-active-agent-of-the-project`);
}

export async function saveTask(pool: Pool, b: any) {
  return inTx(pool, (tx) => saveTaskInTx(tx, b));
}

export async function saveTaskInTx(tx: Tx, b: any) {
  const title = String(b.title || '').trim(); if (!title) throw new Bad('title-required');
  const existing = b.taskId ? await q(tx, 'SELECT ProjectId, Status, AssignedAgentId FROM work.Tasks WHERE TaskId = @t AND Origin = N\'ui\'', { t: [T.str(150), b.taskId] }) : [];
  if (b.taskId && !existing.length) throw new Bad('task-not-found');
  const projectId = existing.length ? existing[0].ProjectId : String(b.projectId || '');
  const pr = await q(tx, 'SELECT Status FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), projectId] });
  if (!pr.length || pr[0].Status === 'archived') throw new Bad('project-not-available');
  await checkAgentInProject(tx, b.assignedAgentId || null, projectId, 'assignee');
  await checkAgentInProject(tx, b.supervisorId || null, projectId, 'supervisor');
  if (b.parentTaskId) {
    const par = await q(tx, 'SELECT ProjectId FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), b.parentTaskId] });
    if (!par.length || String(par[0].ProjectId).toLowerCase() !== projectId.toLowerCase() || b.parentTaskId === b.taskId) throw new Bad('invalid-parent');
  }
  if (b.milestoneId) {
    const m = await q(tx, 'SELECT 1 AS x FROM core.ProjectMilestones WHERE MilestoneId = @m AND ProjectId = @p', { m: [T.big(), b.milestoneId], p: [T.str(100), projectId] });
    if (!m.length) throw new Bad('invalid-milestone');
  }
  const id = b.taskId || `task-${uid().slice(0, 12)}`;
  const assignee = b.assignedAgentId || null;
  const p: P = {
    id: [T.str(150), id], p: [T.str(100), projectId], par: [T.str(150), b.parentTaskId || null], t: [T.str(400), cut(title, 400)], d: [T.text(), b.description ?? null], o: [T.text(), b.objective ?? null],
    a: [T.id(), assignee], s: [T.id(), b.supervisorId || null], pr: [T.tiny(), b.priority == null || b.priority === '' ? null : Math.min(Math.max(Number(b.priority) || 0, 1), 4)],
    dl: [T.time(), toDate(b.deadline)], na: [T.text(), b.nextAction ?? null], m: [T.big(), b.milestoneId || null],
  };
  if (existing.length) {
    await q(tx, `UPDATE work.Tasks SET ParentTaskId = @par, Title = @t, Description = @d, Objective = @o, AssignedAgentId = @a, SupervisorId = @s, Priority = @pr, Deadline = @dl, NextAction = @na, MilestoneId = @m,
      Status = CASE WHEN @a IS NOT NULL AND Status IN (N'backlog', N'pending', N'ready') THEN N'assigned' ELSE Status END, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @id`, p);
    if ((existing[0].AssignedAgentId || null) !== assignee) {
      await logTask(tx, id, 'assigned', assignee ? `assigned to ${assignee}` : 'unassigned', null, null, null);
      if (assignee) await notify(tx, { projectId, to: assignee, taskId: id, kind: 'request', body: `تم إسناد تاسك لك: ${title}`, auto: true });
    }
  } else {
    await q(tx, `INSERT work.Tasks (TaskId, ProjectId, ParentTaskId, AssignedAgentId, SupervisorId, Kind, Title, Description, Objective, Priority, Deadline, NextAction, MilestoneId, Status, Origin, CreatedAt)
      VALUES (@id, @p, @par, @a, @s, N'work', @t, @d, @o, @pr, @dl, @na, @m, CASE WHEN @a IS NOT NULL THEN N'assigned' ELSE N'backlog' END, N'ui', SYSUTCDATETIME())`, p);
    for (const text of Array.isArray(b.criteria) ? b.criteria : []) {
      if (String(text).trim()) await q(tx, 'INSERT work.AcceptanceCriteria (TaskId, Text) VALUES (@t, @x)', { t: [T.str(150), id], x: [T.str(1000), cut(String(text).trim(), 1000)] });
    }
    for (const dep of Array.isArray(b.dependsOn) ? b.dependsOn : []) await addDependencyTx(tx, id, dep);
    await logTask(tx, id, 'created', title, null, assignee ? 'assigned' : 'backlog');
    await audit(tx, { projectId, taskId: id, agentId: assignee, type: 'task.created', message: title });
    if (assignee) await notify(tx, { projectId, to: assignee, taskId: id, kind: 'request', body: `تم إسناد تاسك لك: ${title}`, auto: true });
  }
  return { taskId: id };
}

async function addDependencyTx(tx: Tx, taskId: string, dep: string, expectedStatus?: string) {
  const lock = await q(tx, `DECLARE @result int;
    EXEC @result = sp_getapplock @Resource = N'DRVO-task-dependency-graph', @LockMode = N'Exclusive',
      @LockOwner = N'Transaction', @LockTimeout = 3000;
    SELECT @result AS result;`);
  if (Number(lock[0]?.result ?? -1) < 0) throw new Bad('dependency-graph-busy');
  const a = await q(tx, 'SELECT ProjectId, Status FROM work.Tasks WITH (UPDLOCK, ROWLOCK) WHERE TaskId = @t', { t: [T.str(150), taskId] });
  const d = await q(tx, 'SELECT ProjectId FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), dep] });
  if (!a.length || !d.length || String(a[0].ProjectId).toLowerCase() !== String(d[0].ProjectId).toLowerCase()) throw new Bad('dependency-must-be-in-same-project');
  if (expectedStatus !== undefined && expectedStatus !== a[0].Status) throw new Bad('task-status-changed');
  if (taskId === dep || (await wouldCycle(tx, taskId, dep))) throw new Bad('dependency-cycle');
  await q(tx, `IF NOT EXISTS (SELECT 1 FROM work.TaskDependencies WHERE TaskId = @t AND DependsOnTaskId = @d) INSERT work.TaskDependencies (TaskId, DependsOnTaskId) VALUES (@t, @d)`, { t: [T.str(150), taskId], d: [T.str(150), dep] });
}

export async function setDependency(pool: Pool, b: any) {
  return inTx(pool, async (tx) => {
    if (b.remove) await q(tx, 'DELETE work.TaskDependencies WHERE TaskId = @t AND DependsOnTaskId = @d', { t: [T.str(150), b.taskId], d: [T.str(150), b.dependsOn] });
    else await addDependencyTx(tx, b.taskId, b.dependsOn, b.expectedStatus);
    await logTask(tx, b.taskId, b.remove ? 'dependency-removed' : 'dependency-added', b.dependsOn);
    return { ok: true };
  });
}

export async function setStatus(pool: Pool, b: any) {
  return inTx(pool, (tx) => setStatusInTx(tx, b));
}

export async function setStatusInTx(tx: Tx, b: any) {
  const to = String(b.status || '');
  if (!TASK_STATUSES.includes(to)) throw new Bad('invalid-status');
  if (to === 'approved') throw new Bad('use-review-to-approve');
    const r = await q(tx, 'SELECT ProjectId, Status, AssignedAgentId, StartedAt FROM work.Tasks WITH (UPDLOCK, ROWLOCK) WHERE TaskId = @t AND Origin = N\'ui\'', { t: [T.str(150), b.taskId] });
    if (!r.length) throw new Bad('task-not-found');
    const from = r[0].Status as string;
    if (b.expectedStatus !== undefined && b.expectedStatus !== from) throw new Bad('task-status-changed');
    if (from === to) return { ok: true, unchanged: true };
    if (from === 'completed' && !b.reopen) throw new Bad('task-is-completed');
    if (from === 'cancelled' && to !== 'backlog') throw new Bad('task-is-cancelled');
    if (['assigned', 'in-progress', 'waiting'].includes(to) && !r[0].AssignedAgentId) throw new Bad('no-assignee');
    if (to === 'in-progress') {
      const dep = await q(tx, `SELECT COUNT(*) AS n FROM work.TaskDependencies d JOIN work.Tasks x ON x.TaskId = d.DependsOnTaskId WHERE d.TaskId = @t AND x.Status <> N'completed'`, { t: [T.str(150), b.taskId] });
      if (dep[0].n > 0 && !b.allowBlocked) throw new Bad('dependencies-not-completed');
    }
    if (to === 'needs-review' && !['in-progress', 'changes-requested', 'waiting', 'blocked'].includes(from)) throw new Bad('review-needs-work-in-progress');
    if (to === 'completed') {
      if (from !== 'approved') throw new Bad('completion-requires-approved-review');
      await requireEvidence(tx, b.taskId);
    }
    await q(tx, `UPDATE work.Tasks SET Status = @s, StartedAt = CASE WHEN @s = N'in-progress' AND StartedAt IS NULL THEN SYSUTCDATETIME() ELSE StartedAt END,
      CompletedAt = CASE WHEN @s = N'completed' THEN SYSUTCDATETIME() ELSE NULL END, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t`, { t: [T.str(150), b.taskId], s: [T.str(40), to] });
    await logTask(tx, b.taskId, 'status', b.note || null, from, to, b.actorId || null);
    if (to === 'needs-review') {
      const ti = await q(tx, 'SELECT Title FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), b.taskId] });
      await notify(tx, { projectId: r[0].ProjectId, from: r[0].AssignedAgentId, to: await reviewerFor(tx, b.taskId), taskId: b.taskId, kind: 'review', body: `تاسك جاهزة للمراجعة: ${ti[0]?.Title}`, auto: true });
    }
    return { ok: true, from, to };
}

/** A task is done only with evidence: every acceptance criterion verified, or a confirmed (verified) link such as a commit or test result. */
async function requireEvidence(tx: Tx, taskId: string) {
  const c = await q(tx, `SELECT COUNT(*) AS total, SUM(CASE WHEN State = N'verified' THEN 1 ELSE 0 END) AS ok FROM work.AcceptanceCriteria WHERE TaskId = @t`, { t: [T.str(150), taskId] });
  if (c[0].total > 0 && c[0].ok < c[0].total) throw new Bad('criteria-not-verified');
  if (c[0].total === 0) {
    const l = await q(tx, 'SELECT COUNT(*) AS n FROM work.TaskLinks WHERE TaskId = @t AND Confirmed = 1', { t: [T.str(150), taskId] });
    if (!l[0].n) throw new Bad('evidence-required');
  }
}

export async function addCriterion(pool: Pool, b: any) {
  if (!String(b.text || '').trim()) throw new Bad('text-required');
  await q(pool, 'INSERT work.AcceptanceCriteria (TaskId, Text) VALUES (@t, @x)', { t: [T.str(150), b.taskId], x: [T.str(1000), cut(String(b.text).trim(), 1000)] });
  await logTask(pool, b.taskId, 'criterion-added', b.text);
  return { ok: true };
}

export async function verifyCriterion(pool: Pool, b: any) {
  const open = b.state === 'open';
  if (!open && !String(b.evidence || '').trim()) throw new Bad('evidence-required');
  const r = await q(pool, `UPDATE work.AcceptanceCriteria SET State = @s, Evidence = @e, VerifiedBy = @by, VerifiedAt = CASE WHEN @s = N'verified' THEN SYSUTCDATETIME() ELSE NULL END
    OUTPUT INSERTED.TaskId WHERE CriterionId = @id`, { id: [T.big(), b.criterionId], s: [T.str(12), open ? 'open' : 'verified'], e: [T.text(), open ? null : String(b.evidence).trim()], by: [T.id(), b.verifiedBy || null] });
  if (!r.length) throw new Bad('criterion-not-found');
  await logTask(pool, r[0].TaskId, open ? 'criterion-reopened' : 'criterion-verified', String(b.evidence || '').slice(0, 300), null, null, b.verifiedBy || null);
  return { ok: true };
}

export async function addLink(pool: Pool, b: any) {
  if (!['conversation', 'message', 'file', 'decision', 'github', 'test', 'evidence'].includes(b.type) || !String(b.ref || '').trim()) throw new Bad('type-and-ref-required');
  let note: string | null = b.note ?? null, confirmed = !!b.confirmed;
  if (b.type === 'github') {
    const tp = await q(pool, 'SELECT ProjectId FROM work.Tasks WHERE TaskId = @t', { t: [T.str(150), b.taskId] });
    const hit = tp.length ? await confirmCommit(pool, tp[0].ProjectId, b.ref) : null;
    if (hit) { confirmed = true; note = `verified against synced repository: ${hit}${note ? ` | ${note}` : ''}`; }
  }
  await q(pool, 'INSERT work.TaskLinks (TaskId, LinkType, Ref, Note, Confirmed) VALUES (@t, @ty, @r, @n, @c)',
    { t: [T.str(150), b.taskId], ty: [T.str(20), b.type], r: [T.str(500), cut(String(b.ref).trim(), 500)], n: [T.str(1000), cut(note, 1000)], c: [T.bit(), confirmed ? 1 : 0] });
  await logTask(pool, b.taskId, 'link-added', `${b.type}: ${b.ref}${confirmed ? ' (confirmed)' : ' (reported)'}`);
  return { ok: true };
}

export async function reviewTask(pool: Pool, b: any) {
  return inTx(pool, (tx) => reviewTaskInTx(tx, b));
}

export async function reviewTaskInTx(tx: Tx, b: any) {
  if (!['approved', 'changes-requested'].includes(b.decision)) throw new Bad('invalid-decision');
    const r = await q(tx, 'SELECT Status, AssignedAgentId, ProjectId, Title FROM work.Tasks WITH (UPDLOCK, ROWLOCK) WHERE TaskId = @t', { t: [T.str(150), b.taskId] });
    if (!r.length) throw new Bad('task-not-found');
    if (r[0].Status !== 'needs-review') throw new Bad('task-not-awaiting-review');
    if (b.reviewerId && String(b.reviewerId).toLowerCase() === String(r[0].AssignedAgentId || '').toLowerCase()) throw new Bad('reviewer-not-independent');
    await checkReviewer(tx, b.reviewerId || null, r[0].ProjectId);
    if (b.decision === 'approved') await requireEvidence(tx, b.taskId);
    await q(tx, 'INSERT work.TaskReviews (TaskId, ReviewerId, Decision, Notes) VALUES (@t, @r, @d, @n)', { t: [T.str(150), b.taskId], r: [T.id(), b.reviewerId || null], d: [T.str(20), b.decision], n: [T.text(), b.notes ?? null] });
    await q(tx, 'UPDATE work.Tasks SET Status = @s, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t', { t: [T.str(150), b.taskId], s: [T.str(40), b.decision] });
    await logTask(tx, b.taskId, 'review', b.notes || null, 'needs-review', b.decision, b.reviewerId || null);
    if (r[0].AssignedAgentId) await notify(tx, { projectId: r[0].ProjectId, from: b.reviewerId || null, to: r[0].AssignedAgentId, taskId: b.taskId, kind: 'review', body: `نتيجة مراجعة "${r[0].Title}": ${b.decision === 'approved' ? 'معتمدة' : 'مطلوب تعديلات'}${b.notes ? ` — ${b.notes}` : ''}`, auto: true });
    return { ok: true };
}

// ---------------- context package + execution requests ----------------
function relevanceTerms(task: any): string[] {
  if (!task) return [];
  const text = [task.task?.title, task.task?.description, task.task?.objective, ...(task.criteria || []).map((c: any) => c.text)].filter(Boolean).join(' ').toLowerCase();
  const stop = new Set(['the', 'and', 'for', 'with', 'من', 'في', 'على', 'الى', 'إلى', 'عن', 'هذا', 'هذه', 'ان', 'أن']);
  return [...new Set(text.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !stop.has(w)))].slice(0, 25);
}

export async function contextPackage(pool: Pool, agentId: string, taskId: string | null = null, replies = 5, maxChars = 9000) {
  const a = await q(pool, `SELECT a.Name AS name, a.Role AS role, a.Title AS title, a.Instructions AS instructions, p.ProjectId AS projectId, p.Name AS pname, p.Objective AS objective, p.Instructions AS pinstr, p.Rules AS rules
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId WHERE a.AgentId = @a AND a.IsDeleted = 0 AND a.ArchivedAt IS NULL`, { a: [T.id(), agentId] });
  if (!a.length) return null;
  const ag = a[0]; const lines: string[] = [];
  const sec = (h: string, body: string | null | undefined) => { if (body && String(body).trim()) lines.push(`## ${h}\n${String(body).trim()}`); };
  sec('المشروع', `${ag.pname}${ag.objective ? `\nالهدف: ${ag.objective}` : ''}`);
  sec('تعليمات المشروع', [ag.pinstr, ag.rules].filter(Boolean).join('\n'));
  sec('هويتك', `${ag.name}${ag.title ? ` — ${ag.title}` : ''}${ag.role ? ` (${ag.role})` : ''}${ag.instructions ? `\n${ag.instructions}` : ''}`);
  const tid = taskId || (await q(pool, `SELECT TOP 1 TaskId FROM work.Tasks WHERE AssignedAgentId = @a AND ProjectId = @p AND Origin = N'ui' AND Status IN (N'in-progress', N'assigned', N'changes-requested', N'ready') ORDER BY CASE Status WHEN N'in-progress' THEN 0 WHEN N'changes-requested' THEN 1 WHEN N'assigned' THEN 2 ELSE 3 END, UpdatedAt DESC`, { a: [T.id(), agentId], p: [T.str(100), ag.projectId] }))[0]?.TaskId || null;
  let task: any = null;
  if (tid) {
    const d = await taskDetail(pool, tid);
    if (!d || String(d.task.projectId).toLowerCase() !== String(ag.projectId).toLowerCase() || String(d.task.agentId || '').toLowerCase() !== agentId.toLowerCase()) throw new Bad('task-context-outside-agent-scope');
    if (d) {
      task = d;
      const t = d.task;
      sec('التاسك الحالية', `${t.title}\n${t.description || ''}${t.objective ? `\nالهدف: ${t.objective}` : ''}${t.nextAction ? `\nالخطوة التالية: ${t.nextAction}` : ''}`);
      sec('شروط القبول', d.criteria.map((c: any) => `- [${c.state === 'verified' ? 'x' : ' '}] ${c.text}`).join('\n'));
      sec('الاعتماديات', d.dependencies.map((x: any) => `- ${x.title} (${x.status})`).join('\n'));
      sec('ملاحظات المراجعة', d.reviews.slice(0, 2).filter((x: any) => x.notes).map((x: any) => `- ${x.decision}: ${x.notes}`).join('\n'));
    }
  }
  const cp = await q(pool, `SELECT TOP 1 cp.Summary, cp.NextAction FROM memory.AgentCheckpoints cp JOIN chat.Conversations c ON c.ConversationId = cp.ConversationId WHERE cp.AgentId = @a AND c.AgentId = @a AND c.ProjectId = @p ORDER BY cp.CreatedAt DESC`, { a: [T.id(), agentId], p: [T.str(100), ag.projectId] });
  if (cp.length) sec('آخر نقطة استعادة', [cp[0].Summary, cp[0].NextAction && `الخطوة التالية: ${cp[0].NextAction}`].filter(Boolean).join('\n'));
  // Context Engine: pick what is relevant to THIS task (keyword overlap with title/description/criteria), not just what is recent.
  const terms = relevanceTerms(task);
  const score = (text: string, bonus = 0) => { const l = text.toLowerCase(); let n = bonus; for (const t of terms) if (l.includes(t)) n += 2; return n; };
  const pick = (rows: any[], textOf: (r: any) => string, n: number, bonusOf: (r: any) => number = () => 0) =>
    rows.map((r, i) => ({ r, s: score(textOf(r), bonusOf(r)) - i * 0.01 })).sort((x, y) => y.s - x.s).slice(0, n).filter((x) => x.s > 0.5 || terms.length === 0).map((x) => x.r);
  if (tid) {
    const prevRes = await q(pool, `SELECT TOP 3 ResultSummary AS r FROM work.ExecutionRequests WHERE TaskId = @t AND ResultSummary IS NOT NULL ORDER BY RequestId DESC`, { t: [T.str(150), tid] });
    sec('نتائج سابقة لهذه التاسك (مبلغ عنها، تحتاج تحقق)', prevRes.map((x: any) => `- ${String(x.r).slice(0, 400)}`).join('\n'));
    const ev = await q(pool, `SELECT TOP 6 LinkType AS ty, Ref AS ref, Confirmed AS c FROM work.TaskLinks WHERE TaskId = @t AND LinkType IN (N'test', N'github', N'evidence') ORDER BY LinkId DESC`, { t: [T.str(150), tid] });
    sec('أدلة ونتائج اختبارات', ev.map((x: any) => `- [${x.ty}${x.c ? ', مؤكد' : ', مبلغ عنه'}] ${String(x.ref).slice(0, 200)}`).join('\n'));
    const fl = await q(pool, `SELECT TOP 6 FileName AS n FROM chat.Attachments WHERE ProjectId = @p AND (TaskId = @t OR (TaskId IS NULL AND (AgentId IS NULL OR AgentId = @a))) ORDER BY AttachmentId DESC`, { t: [T.str(150), tid], p: [T.str(100), ag.projectId], a: [T.id(), agentId] });
    sec('ملفات متاحة', fl.map((x: any) => `- ${x.n}`).join('\n'));
  }
  const msgs = await q(pool, `SELECT TOP 5 m.Kind, m.Body, fa.Name AS fromName FROM collab.AgentMessages m LEFT JOIN core.Agents fa ON fa.AgentId = m.FromAgentId
    WHERE m.ToAgentId = @a AND m.ProjectId = @p AND m.Status = N'open' AND (@t IS NULL OR m.TaskId IS NULL OR m.TaskId = @t) ORDER BY m.MessageId DESC`, { a: [T.id(), agentId], p: [T.str(100), ag.projectId], t: [T.str(150), tid] });
  sec('رسائل وتسليمات مفتوحة لك', msgs.map((x: any) => `- (${x.Kind}${x.fromName ? ` من ${x.fromName}` : ''}) ${String(x.Body).slice(0, 700)}`).join('\n'));
  const kn = await q(pool, `SELECT TOP 80 Kind, Title, Body, Certainty, AgentId, Source, SourceRef FROM memory.KnowledgeRecords WHERE (ProjectId = @p OR ProjectId IS NULL) AND (AgentId IS NULL OR AgentId = @a) ORDER BY UpdatedAt DESC`, { p: [T.str(100), ag.projectId], a: [T.id(), agentId] });
  sec('معرفة المشروع (الأنسب للتاسك)', pick(kn, (x) => `${x.Title} ${x.Body}`, 6, (x) => (x.Certainty === 'confirmed' ? 1 : 0)).map((x: any) => `- [${x.Kind}${x.Certainty === 'assumed' ? ', افتراض' : ''}] ${x.Title}: ${String(x.Body).slice(0, 300)}${x.SourceRef || x.Source ? ` (مصدر: ${x.SourceRef || x.Source})` : ''}`).join('\n'));
  const dec = await q(pool, 'SELECT TOP 40 Decision FROM memory.Decisions WHERE ProjectId = @p ORDER BY CreatedAt DESC', { p: [T.str(100), ag.projectId] });
  const decPick = [...dec.slice(0, 2), ...pick(dec.slice(2), (x) => x.Decision, 3)];
  sec('قرارات مهمة', decPick.map((x: any) => `- ${x.Decision}`).join('\n'));
  const iss = await q(pool, `SELECT TOP 40 Title, Resolution, Status FROM memory.Issues WHERE ProjectId = @p ORDER BY IssueId DESC`, { p: [T.str(100), ag.projectId] });
  sec('مشاكل وحلول', pick(iss, (x) => `${x.Title} ${x.Resolution || ''}`, 4, (x) => (x.Status === 'open' ? 1 : 0)).map((x: any) => `- ${x.Title} (${x.Status})${x.Resolution ? ` → ${x.Resolution}` : ''}`).join('\n'));
  const summary = await q(pool, `SELECT TOP 1 s.Summary FROM memory.ConversationSummaries s JOIN chat.Conversations c ON c.ConversationId = s.ConversationId
    WHERE s.AgentId = @a AND c.AgentId = @a AND c.ProjectId = @p ORDER BY s.CreatedAt DESC`, { a: [T.id(), agentId], p: [T.str(100), ag.projectId] });
  if (summary.length) sec('ملخص محادثة محفوظة (يحتاج مراجعة)', String(summary[0].Summary || '').slice(0, 800));
  const rep = await q(pool, `SELECT TOP (@n) m.Content FROM chat.Messages m JOIN chat.Conversations c ON c.ConversationId = m.ConversationId WHERE m.AgentId = @a AND c.AgentId = @a AND c.ProjectId = @p AND m.Role = 2 ORDER BY m.MessageId DESC`, { a: [T.id(), agentId], p: [T.str(100), ag.projectId], n: [T.int(), replies] });
  sec(`آخر ${rep.length} ردود`, rep.reverse().map((x: any, i: number) => `--- رد ${i + 1} ---\n${String(x.Content).slice(-1500)}`).join('\n'));
  const full = lines.join('\n\n');
  return { taskId: tid, text: full.slice(0, maxChars), task, truncated: full.length > maxChars, maxChars };
}

async function executionCandidate(db: Pool | Tx, b: any, lock = false) {
  const params: P = { t: [T.str(150), b.taskId] };
  const t = await q(db, `SELECT Status, AssignedAgentId FROM work.Tasks ${lock ? 'WITH (UPDLOCK, ROWLOCK)' : ''}
    WHERE TaskId = @t AND Origin = N'ui'`, params);
  if (!t.length) throw new Bad('task-not-found');
  if (b.expectedStatus !== undefined && b.expectedStatus !== t[0].Status) throw new Bad('task-status-changed');
  if (!t[0].AssignedAgentId) throw new Bad('no-assignee');
  if (!['assigned', 'ready', 'in-progress', 'changes-requested'].includes(t[0].Status)) throw new Bad('task-status-not-executable');
  const dep = await q(db, `SELECT COUNT(*) AS n FROM work.TaskDependencies d JOIN work.Tasks x ON x.TaskId = d.DependsOnTaskId WHERE d.TaskId = @t AND x.Status <> N'completed'`, { t: [T.str(150), b.taskId] });
  if (dep[0].n > 0) throw new Bad('dependencies-not-completed');
  const pend = await q(db, `SELECT COUNT(*) AS n FROM work.ExecutionRequests WHERE TaskId = @t AND (Status = N'prepared' OR (Status = N'sent' AND ResultSummary IS NULL))`, { t: [T.str(150), b.taskId] });
  if (pend[0].n > 0) throw new Bad('request-already-prepared');
  return t[0].AssignedAgentId;
}

export async function prepareExecution(pool: Pool, b: any) {
  const agentId = await executionCandidate(pool, b);
  const instr = String(b.instruction || '').trim() || 'ابدأ تنفيذ التاسك دي، وفي آخر ردك اكتب بوضوح: ما تم تنفيذه، الأدلة (ملفات/Commits/نتائج اختبارات)، وما تبقى.';
  const tail = `\n\n## المطلوب الآن\n${instr}`.slice(0, 1200);
  // the extension refuses commands over 4000 chars: context is trimmed (task first, old replies last), never the instruction
  const ctx = await contextPackage(pool, agentId, b.taskId, 5, 3900 - tail.length);
  if (!ctx) throw new Bad('task-context-unavailable');
  const prompt = `${ctx.text}${tail}`;
  return inTx(pool, async (tx) => {
    if (await executionCandidate(tx, b, true) !== agentId) throw new Bad('task-assignee-changed');
    const r = await q(tx, `INSERT work.ExecutionRequests (TaskId, AgentId, Prompt) OUTPUT INSERTED.RequestId VALUES (@t, @a, @p)`,
      { t: [T.str(150), b.taskId], a: [T.id(), agentId], p: [T.text(), prompt] });
    await logTask(tx, b.taskId, 'execution-prepared', `request ${r[0].RequestId}`);
    return { requestId: Number(r[0].RequestId), prompt };
  });
}

export async function pendingRequests(pool: Pool, agentId: string) {
  return q(pool, `SELECT r.RequestId AS requestId, r.TaskId AS taskId, ISNULL(t.Title, r.Title) AS title, r.Purpose AS purpose, r.Prompt AS prompt, r.CreatedAt AS createdAt FROM work.ExecutionRequests r LEFT JOIN work.Tasks t ON t.TaskId = r.TaskId
    WHERE r.AgentId = @a AND r.Status = N'prepared' ORDER BY r.RequestId`, { a: [T.id(), agentId] });
}

export async function cancelRequest(pool: Pool, b: any) {
  const id = Number(b.requestId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Bad('request-not-found');
  return inTx(pool, async (tx) => {
    const params: P = { r: [T.big(), id] };
    const rows = await q(tx, 'SELECT Status, Purpose, RefId FROM work.ExecutionRequests WHERE RequestId = @r', params);
    const request = rows[0];
    if (!request) throw new Bad('request-not-found');
    if (request.Status === 'cancelled') return { ok: true, unchanged: true };
    if (request.Status !== 'prepared') throw new Bad('request-not-cancellable');
    // Use the same parent-first lock order as manual reply ingestion. A
    // cancellation must not race an already accepted reply or close a sent request.
    const parent: P = { i: [T.big(), request.RefId] };
    let parentStatus: string | null = null;
    if (request.Purpose === 'plan' && request.RefId != null) {
      const plan = await q(tx, 'SELECT Status FROM ai.Plans WITH (UPDLOCK, ROWLOCK) WHERE PlanId = @i', parent);
      parentStatus = plan[0]?.Status ?? null;
    } else if (['review','advice','extract'].includes(request.Purpose) && request.RefId != null) {
      parent.k = [T.str(20), request.Purpose];
      const analysis = await q(tx, 'SELECT Status FROM ai.Analyses WITH (UPDLOCK, ROWLOCK) WHERE AnalysisId = @i AND Kind = @k', parent);
      parentStatus = analysis[0]?.Status ?? null;
    }
    const changed = await q(tx, "UPDATE work.ExecutionRequests SET Status = N'cancelled' OUTPUT INSERTED.RequestId WHERE RequestId = @r AND Status = N'prepared'", params);
    if (!changed.length) {
      const current = await q(tx, 'SELECT Status FROM work.ExecutionRequests WHERE RequestId = @r', params);
      if (current[0]?.Status === 'cancelled') return { ok: true, unchanged: true };
      throw new Bad('request-not-cancellable');
    }
    // Do not overwrite historical decisions. Retain the request and its parent.
    if (parentStatus === 'awaiting-reply') {
      if (request.Purpose === 'plan') {
        await q(tx, "UPDATE ai.Plans SET Status = N'rejected', DecidedAt = SYSUTCDATETIME() WHERE PlanId = @i AND Status = N'awaiting-reply'", parent);
      } else {
        await q(tx, "UPDATE ai.Analyses SET Status = N'dismissed', DecidedAt = SYSUTCDATETIME() WHERE AnalysisId = @i AND Kind = @k AND Status = N'awaiting-reply'", parent);
      }
    }
    return { ok: true };
  });
}

/** Called from sync (extension reports a verified send of a prepared request). */
export async function markRequestSent(tx: Tx, p: any) {
  const r = await q(tx, `UPDATE work.ExecutionRequests SET Status = N'sent', SentAt = SYSUTCDATETIME(), MessageKey = @k OUTPUT INSERTED.TaskId WHERE RequestId = @r AND Status = N'prepared'`,
    { r: [T.big(), p.requestId], k: [T.key(), cut(p.messageKey, 200)] });
  if (!r.length) return;
  const t = r[0].TaskId;
  if (!t) return; // plan / review / knowledge / init prompts are not tied to a task
  await q(tx, `UPDATE work.Tasks SET Status = N'in-progress', StartedAt = ISNULL(StartedAt, SYSUTCDATETIME()), UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t AND Status IN (N'assigned', N'ready', N'changes-requested')`, { t: [T.str(150), t] });
  await logTask(tx, t, 'execution-sent', `request ${p.requestId} sent (verified)`, null, 'in-progress');
  if (p.conversationId) await q(tx, `INSERT work.TaskLinks (TaskId, LinkType, Ref, Note, Confirmed) VALUES (@t, N'conversation', @c, N'prompt sent by DRVO', 1)`, { t: [T.str(150), t], c: [T.str(500), p.conversationId] });
}

/** Safe single-field assignment (used by the Virtual Office); never overwrites other task fields. */
export async function assignTask(pool: Pool, b: any) {
  const t = await q(pool, `SELECT ProjectId, Status FROM work.Tasks WHERE TaskId = @t AND Origin = N'ui'`, { t: [T.str(150), b.taskId] });
  if (!t.length) throw new Bad('task-not-found');
  if (['completed', 'cancelled'].includes(t[0].Status)) throw new Bad('task-closed');
  await checkAgentInProject(pool, b.agentId, t[0].ProjectId, 'assignee');
  await q(pool, `UPDATE work.Tasks SET AssignedAgentId = @a, Status = CASE WHEN Status = N'backlog' THEN N'assigned' ELSE Status END, UpdatedAt = SYSUTCDATETIME() WHERE TaskId = @t`, { t: [T.str(150), b.taskId], a: [T.id(), b.agentId] });
  await logTask(pool, b.taskId, 'assigned', `assigned to ${b.agentId}`);
  return { ok: true };
}
