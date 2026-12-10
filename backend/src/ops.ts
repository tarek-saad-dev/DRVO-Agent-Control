// Operations: rule-based conflict detection, attention/notification sources, per-agent hub, data-integrity audit.
// Everything here is computed from stored data (no AI needed).
import { Pool, q, T } from './db';
import { Bad, AGENT_ROLES, agentProfileFields, setAgentProfile } from './manage';
import { reviewerFor } from './collab';
import { contextPackage, prepareExecution } from './tasks';

export async function conflicts(pool: Pool, projectId: string | null = null) {
  const p = { p: [T.str(100), projectId] as [any, any] };
  const out: { type: string; projectId: string; taskId: string | null; text: string }[] = [];
  const add = (rows: any[], type: string, text: (r: any) => string) => rows.forEach((r) => out.push({ type, projectId: r.ProjectId, taskId: r.TaskId || null, text: text(r) }));
  const live = `t.Origin = N'ui' AND t.Status NOT IN (N'completed', N'cancelled') AND pr.IsTest = 0 AND pr.Status <> N'archived' AND (@p IS NULL OR t.ProjectId = @p)`;
  add(await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title, d.Title AS DepTitle FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId JOIN work.TaskDependencies x ON x.TaskId = t.TaskId JOIN work.Tasks d ON d.TaskId = x.DependsOnTaskId WHERE ${live} AND d.Status = N'cancelled'`, p),
    'dependency-cancelled', (r) => `"${r.Title}" تعتمد على تاسك ملغاة: ${r.DepTitle}`);
  add(await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE ${live} AND (a.ArchivedAt IS NOT NULL OR a.IsDeleted = 1 OR a.ProjectId <> t.ProjectId)`, p),
    'assignee-unavailable', (r) => `"${r.Title}" مسندة لـ Agent مؤرشف أو من مشروع آخر`);
  add(await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title, d.Title AS DepTitle FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId JOIN work.TaskDependencies x ON x.TaskId = t.TaskId JOIN work.Tasks d ON d.TaskId = x.DependsOnTaskId WHERE ${live} AND t.Deadline IS NOT NULL AND d.Deadline IS NOT NULL AND t.Deadline < d.Deadline`, p),
    'deadline-before-dependency', (r) => `موعد "${r.Title}" قبل موعد ما تعتمد عليه (${r.DepTitle})`);
  add(await q(pool, `SELECT MIN(t.TaskId) AS TaskId, t.ProjectId, t.Title FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId WHERE ${live} GROUP BY t.ProjectId, t.Title HAVING COUNT(*) > 1`, p),
    'duplicate-task', (r) => `تاسك مكررة: "${r.Title}"`);
  add(await q(pool, `SELECT MIN(t.TaskId) AS TaskId, t.ProjectId, a.Name FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE ${live} AND t.Status = N'in-progress' GROUP BY t.ProjectId, a.AgentId, a.Name HAVING COUNT(*) > 1`, p),
    'agent-overloaded', (r) => `${r.Name} عنده أكثر من تاسك قيد التنفيذ في نفس الوقت`);
  add(await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId WHERE ${live} AND t.Status = N'in-progress' AND EXISTS (SELECT 1 FROM work.TaskDependencies x JOIN work.Tasks d ON d.TaskId = x.DependsOnTaskId WHERE x.TaskId = t.TaskId AND d.Status <> N'completed')`, p),
    'started-before-dependencies', (r) => `"${r.Title}" بدأت قبل اكتمال اعتمادياتها`);
  return out;
}

/** Notification sources beyond tasks/issues/messages (those stay in dashboard.ts). Each item: {kind,id,projectId,text,reason,link?}. */
export async function extraAttention(pool: Pool) {
  const items: any[] = [];
  const keep = `pr.IsTest = 0 AND pr.Status <> N'archived'`;
  for (const r of await q(pool, `SELECT p.PlanId, p.ProjectId, p.Status FROM ai.Plans p JOIN core.Projects pr ON pr.ProjectId = p.ProjectId WHERE p.Status IN (N'draft', N'approved') AND ${keep}`))
    items.push({ kind: 'plan', id: String(r.PlanId), projectId: r.ProjectId, text: r.Status === 'draft' ? 'خطة مشروع تنتظر مراجعتك واعتمادها' : 'خطة معتمدة جاهزة للتطبيق', reason: 'approval' });
  for (const r of await q(pool, `SELECT a.AnalysisId, a.ProjectId, a.TaskId, a.Kind, a.Summary FROM ai.Analyses a JOIN core.Projects pr ON pr.ProjectId = a.ProjectId WHERE a.Status = N'proposed' AND ${keep}`))
    items.push({ kind: 'analysis', id: String(r.AnalysisId), projectId: r.ProjectId, taskId: r.TaskId, text: `اقتراح ذكي (${r.Kind}) ينتظر قرارك: ${String(r.Summary || '').slice(0, 80)}`, reason: 'approval' });
  for (const r of await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId WHERE t.Origin = N'ui' AND t.Status = N'assigned' AND ${keep}`))
    items.push({ kind: 'new-task', id: r.TaskId, projectId: r.ProjectId, taskId: r.TaskId, text: `تاسك جديدة بانتظار التنفيذ: ${r.Title}`, reason: 'new' });
  for (const r of await q(pool, `SELECT t.TaskId, t.ProjectId, t.Title FROM work.Tasks t JOIN core.Projects pr ON pr.ProjectId = t.ProjectId WHERE t.Origin = N'ui' AND t.Status = N'in-progress' AND t.UpdatedAt < DATEADD(day, -3, SYSUTCDATETIME()) AND ${keep}`))
    items.push({ kind: 'stalled', id: r.TaskId, projectId: r.ProjectId, taskId: r.TaskId, text: `التنفيذ متوقف منذ أكثر من 3 أيام: ${r.Title}`, reason: 'stalled' });
  for (const r of await q(pool, `SELECT DISTINCT a.AgentId, a.Name, a.ProjectId FROM core.Agents a JOIN core.Projects pr ON pr.ProjectId = a.ProjectId JOIN work.Tasks t ON t.AssignedAgentId = a.AgentId AND t.Origin = N'ui' AND t.Status IN (N'assigned', N'in-progress', N'changes-requested')
      LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId WHERE a.IsDeleted = 0 AND a.ArchivedAt IS NULL AND ${keep} AND ISNULL(s.ConnectionStatus, a.Status) NOT IN (N'connected', N'ready')`))
    items.push({ kind: 'disconnected', id: r.AgentId, agentId: r.AgentId, projectId: r.ProjectId, text: `${r.Name} غير متصل وعنده تاسكات مفتوحة`, reason: 'connection' });
  for (const r of await q(pool, `SELECT e.TaskId, e.RequestId, t.Title, t.ProjectId FROM work.ExecutionRequests e JOIN work.Tasks t ON t.TaskId = e.TaskId JOIN core.Projects pr ON pr.ProjectId = t.ProjectId WHERE e.Status = N'result-recorded' AND t.Status NOT IN (N'completed', N'cancelled', N'approved') AND ${keep}`))
    items.push({ kind: 'result', id: String(r.RequestId), taskId: r.TaskId, projectId: r.ProjectId, text: `نتيجة عمل مسجّلة تنتظر المراجعة: ${r.Title}`, reason: 'result' });
  for (const c of await conflicts(pool)) items.push({ kind: 'conflict', id: `${c.type}:${c.taskId || c.text}`, taskId: c.taskId, projectId: c.projectId, text: c.text, reason: c.type });
  return items;
}

export async function dismissState(pool: Pool) {
  const r = await q(pool, `SELECT NKey FROM collab.NotificationState WHERE Status = N'dismissed' AND UpdatedAt > DATEADD(hour, -24, SYSUTCDATETIME())`);
  return new Set<string>(r.map((x: any) => x.NKey));
}
export async function dismiss(pool: Pool, b: any) {
  const key = String(b.key || '').slice(0, 200); if (!key) throw new Bad('key-required');
  await q(pool, `MERGE collab.NotificationState AS t USING (SELECT @k AS NKey) s ON t.NKey = s.NKey WHEN MATCHED THEN UPDATE SET Status = @s, UpdatedAt = SYSUTCDATETIME() WHEN NOT MATCHED THEN INSERT (NKey, Status) VALUES (@k, @s);`,
    { k: [T.str(200), key], s: [T.str(20), b.restore ? 'seen' : 'dismissed'] });
  return { ok: true };
}

// ---------------- agent hub (what the extension shows) ----------------
export async function hub(pool: Pool, agentId: string) {
  const a = await q(pool, `SELECT a.AgentId, a.Name, a.Role, a.ProjectId FROM core.Agents a WHERE a.AgentId = @a AND a.IsDeleted = 0`, { a: [T.id(), agentId] });
  if (!a.length) return null;
  const k = { a: [T.id(), agentId] as [any, any] };
  const msgs = await q(pool, `SELECT TOP 50 m.MessageId AS messageId, m.Kind AS kind, m.Body AS body, m.TaskId AS taskId, m.Auto AS auto, m.CreatedAt AS createdAt FROM collab.AgentMessages m WHERE m.ToAgentId = @a AND m.Status = N'open' ORDER BY m.MessageId DESC`, k);
  const tasks = await q(pool, `SELECT TaskId AS taskId, Title AS title, Status AS status, Priority AS priority, Deadline AS deadline, NextAction AS nextAction FROM work.Tasks WHERE AssignedAgentId = @a AND Origin = N'ui' AND Status NOT IN (N'completed', N'cancelled') ORDER BY CASE Status WHEN N'in-progress' THEN 0 WHEN N'changes-requested' THEN 1 ELSE 2 END, Priority`, k);
  const toReview: any[] = [];
  for (const t of await q(pool, `SELECT TaskId, Title FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' AND Status = N'needs-review'`, { p: [T.str(100), a[0].ProjectId] }))
    if ((await reviewerFor(pool, t.TaskId)) === agentId) toReview.push({ taskId: t.TaskId, title: t.Title });
  const queue = await q(pool, `SELECT r.RequestId AS requestId, r.TaskId AS taskId, ISNULL(t.Title, r.Title) AS title, r.Purpose AS purpose, r.CreatedAt AS createdAt FROM work.ExecutionRequests r LEFT JOIN work.Tasks t ON t.TaskId = r.TaskId WHERE r.AgentId = @a AND r.Status = N'prepared' ORDER BY r.RequestId`, k);
  const cp = await q(pool, `SELECT TOP 1 Summary, NextAction FROM memory.AgentCheckpoints WHERE AgentId = @a ORDER BY CreatedAt DESC`, k);
  const cur = tasks[0];
  let next = cur?.nextAction || null;
  if (!next && cur) { const c = await q(pool, `SELECT TOP 1 Text FROM work.AcceptanceCriteria WHERE TaskId = @t AND State <> N'verified' ORDER BY CriterionId`, { t: [T.str(150), cur.taskId] }); next = c[0] ? `إثبات: ${c[0].Text}` : null; }
  if (!next) next = cp[0]?.NextAction || null;
  const by = (kinds: string[]) => msgs.filter((m: any) => kinds.includes(m.kind));
  return { agent: { agentId, name: a[0].Name, role: a[0].Role },
    inbox: msgs, taskQueue: tasks, executionQueue: queue,
    reviewRequests: [...by(['review']), ...toReview.map((t) => ({ kind: 'review-task', taskId: t.taskId, body: `مراجعة مطلوبة: ${t.title}` }))],
    informationRequests: by(['question', 'request']), notifications: msgs.filter((m: any) => m.auto), pendingDecisions: by(['decision']),
    currentContext: { checkpoint: cp[0]?.Summary || null, currentTask: cur?.title || null }, nextAction: next };
}

// ---------------- data integrity ----------------
export async function integrity(pool: Pool) {
  const checks: [string, string][] = [
    ['tasks assigned to a missing/archived agent or an agent of another project', `SELECT COUNT(*) AS n FROM work.Tasks t JOIN core.Agents a ON a.AgentId = t.AssignedAgentId WHERE t.Origin = N'ui' AND t.Status NOT IN (N'completed', N'cancelled') AND (a.IsDeleted = 1 OR a.ArchivedAt IS NOT NULL OR a.ProjectId <> t.ProjectId)`],
    ['tasks pointing to a missing project', `SELECT COUNT(*) AS n FROM work.Tasks t WHERE NOT EXISTS (SELECT 1 FROM core.Projects p WHERE p.ProjectId = t.ProjectId)`],
    ['dependencies across projects', `SELECT COUNT(*) AS n FROM work.TaskDependencies x JOIN work.Tasks a ON a.TaskId = x.TaskId JOIN work.Tasks b ON b.TaskId = x.DependsOnTaskId WHERE a.ProjectId <> b.ProjectId`],
    ['tasks whose milestone belongs to another project', `SELECT COUNT(*) AS n FROM work.Tasks t JOIN core.ProjectMilestones m ON m.MilestoneId = t.MilestoneId WHERE m.ProjectId <> t.ProjectId`],
    ['completed tasks without an approving review', `SELECT COUNT(*) AS n FROM work.Tasks t WHERE t.Origin = N'ui' AND t.Status = N'completed' AND NOT EXISTS (SELECT 1 FROM work.TaskReviews r WHERE r.TaskId = t.TaskId AND r.Decision = N'approved')`],
    ['messages between agents of different projects', `SELECT COUNT(*) AS n FROM collab.AgentMessages m JOIN core.Agents a ON a.AgentId = m.ToAgentId WHERE a.ProjectId <> m.ProjectId`],
    ['meeting participants outside the meeting project', `SELECT COUNT(*) AS n FROM collab.MeetingParticipants x JOIN collab.Meetings m ON m.MeetingId = x.MeetingId JOIN core.Agents a ON a.AgentId = x.AgentId WHERE a.ProjectId <> m.ProjectId`],
    ['agents pointing to a missing project', `SELECT COUNT(*) AS n FROM core.Agents a WHERE a.IsDeleted = 0 AND NOT EXISTS (SELECT 1 FROM core.Projects p WHERE p.ProjectId = a.ProjectId)`],
    ['conversations pointing to a missing agent', `SELECT COUNT(*) AS n FROM chat.Conversations c WHERE NOT EXISTS (SELECT 1 FROM core.Agents a WHERE a.AgentId = c.AgentId)`],
    ['files linked to a missing task', `SELECT COUNT(*) AS n FROM chat.Attachments f WHERE f.TaskId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM work.Tasks t WHERE t.TaskId = f.TaskId)`],
  ];
  const out = [];
  for (const [name, sql] of checks) out.push({ name, count: Number((await q(pool, sql))[0].n) });
  return { ok: out.every((c) => c.count === 0), checks: out };
}

/** Agent initialization prompt for a new/linked ChatGPT conversation: role, project, team, work and rules from the database (trimmed to the role). */
const INIT_RULES = 'قواعد العمل: التزم بدورك وصلاحياتك فقط؛ لا تدّعِ إنجاز شيء بدون دليل (ملف/Commit/نتيجة اختبار)؛ في نهاية كل رد اكتب: ما تم، الأدلة، المتبقي، الخطوة التالية؛ ميّز المؤكد من المفترض؛ وعند الحاجة لمعلومة أو قرار اطلبها صراحة.';
export async function initPrompt(pool: Pool, agentId: string) {
  const a = await q(pool, `SELECT a.Name AS name, a.Role AS role, a.Specialty AS specialty, a.Skills AS skills, a.Permissions AS perms, p.ProjectId AS projectId, p.Name AS pname, p.ManagerAgentId AS mgr
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId WHERE a.AgentId = @a AND a.IsDeleted = 0`, { a: [T.id(), agentId] });
  if (!a.length) throw new Bad('agent-not-found');
  const ag = a[0];
  const team = await q(pool, `SELECT TOP 12 Name AS name, Role AS role, Specialty AS specialty FROM core.Agents WHERE ProjectId = @p AND IsDeleted = 0 AND ArchivedAt IS NULL AND AgentId <> @a ORDER BY CASE Role WHEN N'project-manager' THEN 0 WHEN N'supervisor' THEN 1 ELSE 2 END, Name`, { p: [T.str(100), ag.projectId], a: [T.id(), agentId] });
  const sup = team.filter((t: any) => t.role === 'supervisor' || t.role === 'reviewer').map((t: any) => t.name);
  const mgr = ag.mgr && ag.mgr !== agentId ? (await q(pool, 'SELECT Name FROM core.Agents WHERE AgentId = @a', { a: [T.id(), ag.mgr] }))[0]?.Name : null;
  const head = [
    `أنت موظف AI في شركة DRVO، وهذه محادثتك المخصصة والدائمة.`,
    `اسمك: ${ag.name} | الدور: ${ag.role || 'غير محدد'}${ag.specialty ? ` | التخصص: ${ag.specialty}` : ''}`,
    ag.skills ? `المهارات: ${String(ag.skills).slice(0, 200)}` : '', ag.perms ? `الصلاحيات: ${String(ag.perms).slice(0, 200)}` : '',
    `المدير: ${mgr || 'غير محدد'} | المشرف/المراجع: ${sup.join('، ') || 'غير محدد'}`,
    `الفريق: ${team.map((t: any) => `${t.name} (${t.role || '-'})`).join('، ') || 'لا يوجد'}`,
  ].filter(Boolean).join('\n');
  const tail = `\n\n${INIT_RULES}\nاكتب "جاهز" فقط الآن، وانتظر أول تاسك أو طلب.`;
  const ctx = await contextPackage(pool, agentId, null, 2, Math.max(500, 3850 - head.length - tail.length));
  const prompt = `${head}\n\n${ctx?.text || ''}${tail}`.slice(0, 3990);
  return { agentId, prompt, chars: prompt.length };
}
/** Queues the initialization prompt in the extension queue (the human reviews it and approves the send there). */
export async function prepareInit(pool: Pool, b: any) {
  const ip = await initPrompt(pool, b.agentId);
  const dup = await q(pool, `SELECT COUNT(*) AS n FROM work.ExecutionRequests WHERE AgentId = @a AND Purpose = N'init' AND Status = N'prepared'`, { a: [T.id(), b.agentId] });
  if (dup[0].n > 0) throw new Bad('request-already-prepared');
  const r = await q(pool, `INSERT work.ExecutionRequests (TaskId, AgentId, Prompt, Purpose, Title) OUTPUT INSERTED.RequestId VALUES (NULL, @a, @p, N'init', N'تهيئة الـ Agent (الدور والمشروع والفريق)')`, { a: [T.id(), b.agentId], p: [T.text(), ip.prompt] });
  return { requestId: Number(r[0].RequestId), prompt: ip.prompt, chars: ip.chars };
}

// ---------------- Execution Center: one place for everything the team is doing and everything that needs the human ----------------
async function step<T>(name: string, p: Promise<T>): Promise<T> { try { return await p; } catch (e: any) { e.message = `${name}: ${e.message}`; throw e; } }
export async function executionCenter(pool: Pool) {
  const agents: any[] = await step('agents', q(pool, `SELECT a.AgentId AS agentId, a.Name AS name, a.Role AS role, a.ProjectId AS projectId, p.Name AS projectName, p.IsTest AS isTest,
      s.ConnectionStatus AS connection, s.ReadinessStatus AS readiness, s.ReadinessReason AS readinessReason, s.ExecutionStatus AS execution, s.LastObservedAt AS lastObservedAt
    FROM core.Agents a JOIN core.Projects p ON p.ProjectId = a.ProjectId LEFT JOIN work.AgentRuntimeState s ON s.AgentId = a.AgentId
    WHERE a.IsDeleted = 0 AND a.ArchivedAt IS NULL AND p.ArchivedAt IS NULL AND p.IsMock = 0 ORDER BY p.IsTest, p.Name, a.Name`));
  const grp = async (name: string, sql: string) => { const m = new Map<string, any>(); for (const r of await step(name, q(pool, sql))) m.set(String(r.k).toLowerCase(), r); return m; };
  const convs = await grp('convs', `SELECT c.AgentId AS k, COUNT(*) AS n, MAX(c.CreatedAt) AS last FROM chat.Conversations c GROUP BY c.AgentId`);
  const lastConv = new Map<string, any>();
  for (const r of await step('lastConv', q(pool, `SELECT c.AgentId AS k, c.ConversationId AS id, c.Url AS url, c.CreatedAt AS at FROM chat.Conversations c`))) { const k = String(r.k).toLowerCase(), cur = lastConv.get(k); if (!cur || r.at > cur.at) lastConv.set(k, r); }
  const taskRows = await step('tasks', q(pool, `SELECT AssignedAgentId AS k, Title AS title, Status AS status, UpdatedAt AS at FROM work.Tasks WHERE Origin = N'ui' AND AssignedAgentId IS NOT NULL AND Status NOT IN (N'completed', N'cancelled')`));
  const reqs = await grp('reqs', `SELECT AgentId AS k, SUM(CASE WHEN Status = N'prepared' THEN 1 ELSE 0 END) AS queued, SUM(CASE WHEN Status = N'sent' AND ResultSummary IS NULL THEN 1 ELSE 0 END) AS awaitingResult, SUM(CASE WHEN Status = N'result-recorded' AND ResultAt > DATEADD(day, -3, SYSUTCDATETIME()) THEN 1 ELSE 0 END) AS recentResults FROM work.ExecutionRequests GROUP BY AgentId`);
  const waits = await grp('waits', `SELECT AgentId AS k, COUNT(*) AS n FROM (SELECT AgentId FROM ai.Plans WHERE Status = N'awaiting-reply' UNION ALL SELECT AgentId FROM ai.Analyses WHERE Status = N'awaiting-reply') x WHERE AgentId IS NOT NULL GROUP BY AgentId`);
  const msgs = await grp('msgs', `SELECT ToAgentId AS k, COUNT(*) AS n FROM collab.AgentMessages WHERE Status = N'open' AND Kind IN (N'review', N'question', N'request') GROUP BY ToAgentId`);
  const rank: Record<string, number> = { 'in-progress': 0, 'changes-requested': 1, assigned: 2 };
  for (const a of agents) {
    const k = String(a.agentId).toLowerCase();
    const mine = taskRows.filter((t: any) => String(t.k).toLowerCase() === k);
    const cur = mine.filter((t: any) => t.status in rank).sort((x: any, y: any) => rank[x.status] - rank[y.status] || +new Date(y.at) - +new Date(x.at))[0];
    const lc = lastConv.get(k), rq = reqs.get(k);
    Object.assign(a, { conversationId: lc?.id || null, conversationUrl: lc?.url || null, conversations: convs.get(k)?.n || 0, currentTask: cur?.title || null, openTasks: mine.length,
      blocked: mine.filter((t: any) => t.status === 'blocked').length, queued: rq?.queued || 0, awaitingResult: rq?.awaitingResult || 0, recentResults: rq?.recentResults || 0, awaitingReply: waits.get(k)?.n || 0, requests: msgs.get(k)?.n || 0 });
  }
  for (const a of agents) {
    const stops: string[] = [];
    if (a.connection && a.connection !== 'connected') stops.push('غير متصل');
    else if (a.readiness && a.readiness !== 'ready') stops.push(`المحادثة غير جاهزة${a.readinessReason ? ` (${a.readinessReason})` : ''}`);
    if (a.blocked) stops.push(`${a.blocked} تاسك محجوب`);
    if (!a.role) stops.push('بدون دور');
    a.stopReasons = stops;
    a.next = a.queued ? 'أرسل البرومبت من الإضافة (Load ← راجع ← Send)' : a.awaitingResult ? 'بانتظار رد المحادثة: الصق النتيجة' : a.awaitingReply ? 'الصق رد المحادثة' : a.requests ? 'عنده طلبات/مراجعات' : a.currentTask ? 'تجهيز تعليمات التاسك الحالية' : 'لا يوجد عمل مُسند';
  }
  let n = 0; const lim = (sql: string) => step('todo' + (++n), q(pool, sql));
  const send = await lim(`SELECT TOP 30 r.RequestId AS requestId, r.AgentId AS agentId, a.Name AS agentName, r.Purpose AS purpose, ISNULL(t.Title, r.Title) AS title, LEN(r.Prompt) AS chars, r.CreatedAt AS createdAt FROM work.ExecutionRequests r JOIN core.Agents a ON a.AgentId = r.AgentId LEFT JOIN work.Tasks t ON t.TaskId = r.TaskId WHERE r.Status = N'prepared' ORDER BY r.RequestId`);
  const record = await lim(`SELECT TOP 30 r.RequestId AS requestId, r.TaskId AS taskId, a.Name AS agentName, t.Title AS title, r.SentAt AS sentAt FROM work.ExecutionRequests r JOIN core.Agents a ON a.AgentId = r.AgentId JOIN work.Tasks t ON t.TaskId = r.TaskId WHERE r.Status = N'sent' AND r.ResultSummary IS NULL AND r.TaskId IS NOT NULL ORDER BY r.RequestId`);
  const paste = [
    ...(await lim(`SELECT TOP 20 PlanId AS id, N'plan' AS kind, ProjectId AS projectId, Goal AS title, Prompt AS prompt, AgentId AS agentId FROM ai.Plans WHERE Status = N'awaiting-reply' ORDER BY PlanId`)),
    ...(await lim(`SELECT TOP 20 AnalysisId AS id, Kind AS kind, ProjectId AS projectId, Summary AS title, Prompt AS prompt, AgentId AS agentId FROM ai.Analyses WHERE Status = N'awaiting-reply' ORDER BY AnalysisId`)),
  ].map((x: any) => ({ ...x, id: Number(x.id) }));
  const plans = (await lim(`SELECT TOP 20 PlanId AS id, ProjectId AS projectId, Goal AS title, Goal AS goal, Status AS status, CreatedAt AS createdAt FROM ai.Plans WHERE Status IN (N'draft', N'approved') ORDER BY PlanId`)).map((x: any) => ({ ...x, id: Number(x.id) }));
  const proposals = (await lim(`SELECT TOP 20 AnalysisId AS id, Kind AS kind, ProjectId AS projectId, TaskId AS taskId, Summary AS title FROM ai.Analyses WHERE Status = N'proposed' ORDER BY AnalysisId`)).map((x: any) => ({ ...x, id: Number(x.id) }));
  const reviews = await lim(`SELECT TOP 30 t.TaskId AS taskId, t.Title AS title, t.ProjectId AS projectId FROM work.Tasks t JOIN core.Projects p ON p.ProjectId = t.ProjectId WHERE t.Origin = N'ui' AND t.Status = N'needs-review' AND p.IsTest = 0 ORDER BY t.UpdatedAt`);
  const names = new Map(agents.map((a: any) => [String(a.agentId).toLowerCase(), a.name]));
  for (const x of paste) (x as any).agentName = names.get(String(x.agentId).toLowerCase()) || null;
  return { agents, todo: { send, paste, record, plans, proposals, reviews }, total: send.length + paste.length + record.length + plans.length + proposals.length + reviews.length };
}

/** Prepare the execution instruction of every task that is ready (assigned, dependencies done, nothing queued yet). */
export async function prepareAll(pool: Pool, b: any) {
  const ts = await q(pool, `SELECT TaskId AS taskId, Title AS title FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' AND AssignedAgentId IS NOT NULL AND Status IN (N'assigned', N'ready', N'changes-requested') ORDER BY ISNULL(Priority, 9), CreatedAt`, { p: [T.str(100), b.projectId] });
  const prepared: any[] = [], skipped: any[] = [];
  for (const t of ts) { try { const r = await prepareExecution(pool, { taskId: t.taskId }); prepared.push({ taskId: t.taskId, title: t.title, requestId: r.requestId }); } catch (e: any) { skipped.push({ taskId: t.taskId, title: t.title, reason: String(e?.message || e) }); } }
  return { prepared, skipped };
}

// ---------------- Team setup: roles, manager, supervisor — existing agents keep their conversations, memory and history ----------------
const ROLE_TEXT: Record<string, string> = {
  'project-manager': 'مدير المشروع: افهم الهدف، قسّمه لمراحل وتاسكات واعتماديات وشروط قبول قابلة للقياس، وزّع العمل حسب تخصص كل موظف، وتابع التقدم والمشاكل وحدّث الخطة. لا تعتمد الخطة بنفسك؛ تُعتمد من المالك.',
  'supervisor': 'المشرف: راجع النتائج مقابل شروط القبول والأدلة فقط (ملفات/Commits/اختبارات). لا تقبل ادعاء "تم" بدون دليل. حدّد المنجز والمتبقي والخطوة التالية وصعّد القرارات للمالك.',
  'reviewer': 'المراجع: راجع الجودة والأدلة وأرجِع ملاحظات محددة أو قبولًا مبررًا.',
  'executor': 'منفّذ: نفّذ التاسكات المسندة إليك ضمن تخصصك، وسلّم دائمًا: ما تم، الأدلة، المتبقي، الخطوة التالية.',
  'marketing': 'تخصصك التسويق وSEO: نفّذ مهام التحسين والمحتوى والتحليل المسندة إليك وسلّم الأدلة والنتائج بوضوح.',
  'designer': 'تخصصك تصميم الواجهات وتجربة المستخدم: نفّذ التاسكات المسندة وسلّم مخرجات وأدلة قابلة للمراجعة.',
  'developer': 'تخصصك التطوير: نفّذ التاسكات المسندة وسلّم الكود/الاختبارات/الأدلة بوضوح.',
};
export async function teamSetup(pool: Pool, b: any) {
  if (!b.projectId || !Array.isArray(b.members) || !b.members.length) throw new Bad('members-required');
  const out: any[] = [];
  for (const m of b.members) {
    if (!m.role || !AGENT_ROLES.includes(m.role)) throw new Bad('invalid-role');
    const cur: any = await agentProfileFields(pool, m.agentId);
    if (!cur) throw new Bad('agent-not-found');
    const own = m.role === 'supervisor' || m.role === 'project-manager' || m.role === 'owner';
    await setAgentProfile(pool, {
      agentId: m.agentId, role: m.role, title: m.title || cur.title, specialty: m.specialty || cur.specialty,
      instructions: cur.instructions && String(cur.instructions).trim() ? cur.instructions : (ROLE_TEXT[m.role] || null),
      supervisorId: !own && b.supervisorAgentId && b.supervisorAgentId !== m.agentId ? b.supervisorAgentId : cur.supervisorId,
      skills: cur.skills, permissions: cur.permissions, avatar: cur.avatar,
    });
    out.push({ agentId: m.agentId, role: m.role });
  }
  return { ok: true, members: out };
}

export async function systemInfo(pool: Pool) {
  const r = await q(pool, `SELECT MAX(ReceivedAt) AS lastSyncAt, COUNT(*) AS receipts FROM audit.SyncReceipts`);
  const ev = await q(pool, `SELECT TOP 1 CreatedAt AS at FROM audit.ActivityEvents WHERE ClientKey IS NOT NULL AND ClientKey NOT LIKE N'selftest:%' ORDER BY CreatedAt DESC`).catch(() => []);
  return { lastSyncAt: r[0].lastSyncAt, receipts: r[0].receipts, lastEventAt: ev[0]?.at || null };
}

export interface SetupCtx { extSeenAt: number | null; pairingOpen: boolean; version: string; schema: number }
/** Wizard: one list of readiness checks with a plain reason and the next action for each. Computed from stored data only. */
export async function setupStatus(pool: Pool, c: SetupCtx) {
  const sys = await systemInfo(pool);
  const ageMin = (d: any) => d ? Math.round((Date.now() - new Date(d).getTime()) / 60000) : null;
  const seen = c.extSeenAt ? Math.round((Date.now() - c.extSeenAt) / 60000) : null;
  const dbAge = ageMin(sys.lastSyncAt);
  const lastAge = [seen, dbAge].filter((x) => x != null).sort((a: any, b: any) => a - b)[0] ?? null;
  const steps: any[] = [];
  steps.push({ id: 'backend', label: 'Backend', status: 'ok', detail: `يعمل (الإصدار ${c.version})` });
  steps.push({ id: 'database', label: 'قاعدة البيانات', status: 'ok', detail: `SQL Server متصل — schema ${c.schema}` });
  let ext: any;
  if (lastAge == null) ext = { status: 'bad', detail: 'لم تتصل أي إضافة بعد. حمّل release\\DRVO-Agent-Control-0.3.3 في Chrome ثم نفّذ الاقتران.', action: 'pair' };
  else if (lastAge <= 10) ext = { status: 'ok', detail: lastAge < 1 ? 'متصلة الآن' : `آخر اتصال منذ ${lastAge} دقيقة` };
  else ext = { status: 'warn', detail: `آخر اتصال منذ ${lastAge} دقيقة — Chrome مغلق أو الإضافة معطلة أو غير مقترنة. افتح Chrome أو أعد الاقتران.`, action: 'pair' };
  steps.push({ id: 'extension', label: 'الإضافة (Extension)', ...ext });
  steps.push({ id: 'pairing', label: 'الاقتران', status: c.pairingOpen ? 'warn' : (lastAge != null && lastAge <= 10 ? 'ok' : 'warn'), detail: c.pairingOpen ? 'نافذة الاقتران مفتوحة الآن — اضغط "اقتران الإضافة" داخل الإضافة خلال دقيقتين' : (lastAge != null && lastAge <= 10 ? 'مقترنة (الإضافة تتصل بالتوكن)' : 'افتح نافذة الاقتران ثم اضغط اقتران في الإضافة'), action: c.pairingOpen ? null : 'pair' });
  steps.push({ id: 'live', label: 'الإرسال الحي', status: 'manual', detail: 'يُفعَّل من إعدادات الإضافة (يتعطل بعد كل تحديث إصدار) وكل إرسال يحتاج تأكيدك في الـ side panel.' });
  const teams = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name,
      SUM(CASE WHEN a.Role = N'project-manager' THEN 1 ELSE 0 END) AS pm, SUM(CASE WHEN a.Role = N'supervisor' THEN 1 ELSE 0 END) AS sup,
      SUM(CASE WHEN a.Role IS NULL THEN 1 ELSE 0 END) AS noRole, COUNT(a.AgentId) AS agents
    FROM core.Projects p LEFT JOIN core.Agents a ON a.ProjectId = p.ProjectId AND a.IsDeleted = 0 AND a.ArchivedAt IS NULL
    WHERE p.IsMock = 0 AND p.IsTest = 0 AND p.ArchivedAt IS NULL GROUP BY p.ProjectId, p.Name HAVING COUNT(a.AgentId) > 0`);
  const gaps = teams.filter((t: any) => !t.pm || !t.sup || t.noRole);
  steps.push({ id: 'team', label: 'الفريق', status: gaps.length ? 'warn' : 'ok', detail: gaps.length ? gaps.map((t: any) => `${t.name}: ${!t.pm ? 'بلا مدير. ' : ''}${!t.sup ? 'بلا مشرف. ' : ''}${t.noRole ? t.noRole + ' بلا دور' : ''}`).join(' | ') : 'كل المشاريع لها مدير ومشرف وأدوار', action: gaps.length ? 'team' : null });
  const legacy = await legacyTestProjects(pool);
  steps.push({ id: 'legacy', label: 'مشاريع تجريبية قديمة', status: legacy.length ? 'warn' : 'ok', detail: legacy.length ? `${legacy.length} مشروع يبدو تجريبيًا ويظهر بين الفعلية` : 'لا يوجد', action: legacy.length ? 'isolate' : null });
  const ready = steps.filter((s) => s.status === 'bad').length === 0;
  return { ready, steps, lastSyncAt: sys.lastSyncAt, extSeenMinutes: seen, legacy, teams: gaps };
}

/** Projects that look like leftovers from tests/imports (auto ids, placeholder names). Never the named real projects. */
export async function legacyTestProjects(pool: Pool) {
  const rows = await q(pool, `SELECT p.ProjectId AS projectId, p.Name AS name, p.CreatedAt AS createdAt,
      (SELECT COUNT(*) FROM core.Agents a WHERE a.ProjectId = p.ProjectId AND a.IsDeleted = 0) AS agents,
      (SELECT COUNT(*) FROM work.Tasks t WHERE t.ProjectId = p.ProjectId) AS tasks
    FROM core.Projects p WHERE p.IsMock = 0 AND p.IsTest = 0 AND p.ArchivedAt IS NULL
      AND (p.ProjectId LIKE N'proj-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' OR p.Name IN (N'Default') OR p.Name LIKE N'name:%' OR p.Name LIKE N'%E2E%' OR p.Name LIKE N'%selftest%')
    ORDER BY p.CreatedAt`);
  return rows.filter((r: any) => Number(r.agents) === 0);
}

/** Reversible: marks projects as test (hidden from dashboard/office/attention). Nothing is deleted. */
export async function isolateProjects(pool: Pool, b: any) {
  const ids: string[] = Array.isArray(b.projectIds) ? b.projectIds : [];
  const ok = new Set((await legacyTestProjects(pool)).map((x: any) => String(x.projectId)));
  const done: string[] = [];
  for (const id of ids) {
    if (!ok.has(id)) continue;
    await q(pool, `UPDATE core.Projects SET IsTest = 1, UpdatedAt = SYSUTCDATETIME() WHERE ProjectId = @id`, { id: [T.str(100), id] });
    done.push(id);
  }
  return { ok: true, isolated: done, skipped: ids.filter((x) => !done.includes(x)) };
}
