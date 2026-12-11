// Intelligence Engine: provider-agnostic (any OpenAI-compatible endpoint: local such as Ollama/LM Studio, or a hosted API the user
// configures). Without an enabled provider NOTHING is generated and the program keeps working with its management features.
// Every call is recorded with the exact text that was sent. A hosted (non-local) provider needs an explicit confirmation per call.
// AI output is only ever a PROPOSAL: plans need approval, reviews need acceptance, extracted knowledge is stored as "assumed".
import { Pool, Tx, inTx, q, T, cut } from './db';
import { Bad, upsertMilestone, upsertKnowledge } from './manage';
import { saveTaskInTx, taskDetail, reviewTaskInTx, setStatusInTx } from './tasks';
import { notify } from './collab';

export const MAX_SENT = 24000;

// ---------------- providers ----------------
export function isLocalUrl(u: string) {
  try { const h = new URL(u).hostname; return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'; } catch { return false; }
}

export async function providerGet(pool: Pool) {
  const r = await q(pool, `SELECT TOP 1 ProviderId AS providerId, Name AS name, BaseUrl AS baseUrl, Model AS model, KeyEnv AS keyEnv, IsLocal AS isLocal, Enabled AS enabled FROM ai.Providers WHERE Enabled = 1 ORDER BY ProviderId DESC`);
  return r[0] || null;
}

export async function providerSave(pool: Pool, b: any) {
  const baseUrl = String(b.baseUrl || '').trim().replace(/\/$/, '');
  if (b.disable) { await q(pool, 'UPDATE ai.Providers SET Enabled = 0'); return { ok: true, configured: false }; }
  if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new Bad('provider-url-invalid');
  if (!String(b.model || '').trim()) throw new Bad('provider-model-required');
  if (b.keyEnv && !/^[A-Z][A-Z0-9_]{1,80}$/.test(String(b.keyEnv))) throw new Bad('key-env-must-be-an-environment-variable-name');
  const local = isLocalUrl(baseUrl);
  if (!local && !/^https:\/\//i.test(baseUrl)) throw new Bad('remote-provider-requires-https');
  await q(pool, 'UPDATE ai.Providers SET Enabled = 0');
  await q(pool, 'INSERT ai.Providers (Name, BaseUrl, Model, KeyEnv, IsLocal, Enabled) VALUES (@n, @u, @m, @k, @l, 1)',
    { n: [T.str(100), cut(b.name || (local ? 'Local model' : 'Hosted API'), 100)], u: [T.str(300), baseUrl], m: [T.str(100), cut(String(b.model).trim(), 100)], k: [T.str(100), b.keyEnv || null], l: [T.bit(), local ? 1 : 0] });
  return { ok: true, configured: true, isLocal: local };
}

export async function callsList(pool: Pool) {
  return q(pool, `SELECT TOP 50 CallId AS callId, Purpose AS purpose, Model AS model, IsLocal AS isLocal, SentChars AS sentChars, SentText AS sentText, Ok AS ok, Error AS error, DurationMs AS durationMs, CreatedAt AS createdAt FROM ai.Calls ORDER BY CallId DESC`);
}

export interface CallOpts { dryRun?: boolean; confirmRemote?: boolean }

/** Sends one chat completion. Returns {preview...} for dryRun, else the model's text. */
export async function callAI(pool: Pool, purpose: string, system: string, user: string, opts: CallOpts = {}): Promise<any> {
  const prov = await providerGet(pool);
  if (!prov) throw new Bad('no-provider-configured');
  const sent = `${system}\n\n---\n\n${user}`.slice(0, MAX_SENT);
  if (opts.dryRun) return { dryRun: true, provider: prov.name, model: prov.model, isLocal: !!prov.isLocal, sentChars: sent.length, preview: sent };
  if (!prov.isLocal && !opts.confirmRemote) throw new Bad('confirm-remote-send-required');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (prov.keyEnv) { const k = process.env[prov.keyEnv]; if (!k) throw new Bad('provider-key-env-not-set'); headers.Authorization = `Bearer ${k}`; }
  const t0 = Date.now();
  let ok = false, err: string | null = null, text = '';
  try {
    const r = await fetch(`${prov.baseUrl}/chat/completions`, { method: 'POST', headers, signal: AbortSignal.timeout(180000),
      body: JSON.stringify({ model: prov.model, temperature: 0.2, messages: [{ role: 'system', content: system }, { role: 'user', content: user.slice(0, MAX_SENT) }] }) });
    if (!r.ok) throw new Bad(`provider-http-${r.status}`);
    const j: any = await r.json();
    text = String(j?.choices?.[0]?.message?.content ?? '');
    if (!text.trim()) throw new Bad('provider-empty-answer');
    ok = true;
  } catch (e: any) { err = String(e?.message || e).slice(0, 400); }
  await q(pool, 'INSERT ai.Calls (Purpose, ProviderId, Model, IsLocal, SentChars, SentText, Ok, Error, DurationMs) VALUES (@p, @pi, @m, @l, @c, @s, @ok, @e, @d)',
    { p: [T.str(40), purpose], pi: [T.int(), prov.providerId], m: [T.str(100), prov.model], l: [T.bit(), prov.isLocal ? 1 : 0], c: [T.int(), sent.length], s: [T.text(), sent], ok: [T.bit(), ok ? 1 : 0], e: [T.str(500), err], d: [T.int(), Date.now() - t0] });
  if (!ok) throw new Bad(err!.startsWith('provider-') ? err! : 'provider-unreachable');
  return text;
}

export function parseJson(text: string): any {
  const t = String(text).replace(/```(?:json)?/gi, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Bad('ai-invalid-json');
  try { return JSON.parse(t.slice(a, b + 1)); } catch { throw new Bad('ai-invalid-json'); }
}

// ---------------- project data given to the model (what is sent) ----------------
async function projectBrief(pool: Pool, projectId: string) {
  const p = await q(pool, 'SELECT Name, Objective, Instructions, Rules FROM core.Projects WHERE ProjectId = @p', { p: [T.str(100), projectId] });
  if (!p.length) throw new Bad('project-not-found');
  const agents = await q(pool, `SELECT AgentId AS id, Name AS name, Role AS role, Specialty AS specialty, Skills AS skills FROM core.Agents WHERE ProjectId = @p AND IsDeleted = 0 AND ArchivedAt IS NULL`, { p: [T.str(100), projectId] });
  const tasks = await q(pool, `SELECT TOP 40 Title AS title, Status AS status FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' AND Status NOT IN (N'cancelled') ORDER BY CreatedAt DESC`, { p: [T.str(100), projectId] });
  return { project: p[0], agents, tasks };
}


// ---------------- ChatGPT conversation mode (default; no API key, no local model) ----------------
// DRVO prepares the prompt for the Project Manager / Supervisor conversation (from the database), queues it in the extension
// (the human reviews and approves the send there, as for any task), and the human pastes the reply back. The reply is parsed,
// validated and only PROPOSED: plans need approval, reviews pass the evidence gate, knowledge is stored as "assumed".
const CHAT_LIMIT = 3900;           // the extension refuses commands over 4000 characters
const CHAT_FOOT = '\n\nرد بكائن JSON واحد فقط داخل code block، بدون أي شرح خارجه.';
function fit(system: string, data: any, trims: Array<(d: any) => boolean>) {
  const build = () => `${system}${CHAT_FOOT}\n\n## البيانات\n${JSON.stringify(data)}`;
  let t = build(), i = 0;
  while (t.length > CHAT_LIMIT) {
    let changed = false;
    while (i < trims.length && !changed) { changed = trims[i](data); if (!changed) i++; }
    if (!changed) throw new Bad('prompt-too-long');
    t = build();
  }
  return t;
}
const popLast = (get: (d: any) => any[]) => (d: any) => { const a = get(d); if (!a || !a.length) return false; a.pop(); return true; };
const clip = (get: (d: any) => string | undefined, set: (d: any, v: string) => void) => (d: any) => { const v = get(d); if (!v || v.length <= 200) return false; set(d, v.slice(0, Math.floor(v.length * 0.7))); return true; };

async function pickAgent(pool: Pool, projectId: string, explicit: string | null, roles: string[], what: string, excluded: string | null = null) {
  if (explicit && excluded && explicit.toLowerCase() === excluded.toLowerCase()) throw new Bad('reviewer-not-independent');
  const roleParams = Object.fromEntries(roles.map((x, i) => ['r' + i, [T.str(40), x] as [any, any]]));
  const roleList = roles.map((_, i) => '@r' + i).join(',');
  if (explicit) {
    const r = await q(pool, `SELECT AgentId FROM core.Agents WHERE AgentId = @a AND ProjectId = @p AND IsDeleted = 0 AND ArchivedAt IS NULL AND (@x IS NULL OR AgentId <> @x) AND Role IN (${roleList})`, { a: [T.id(), explicit], p: [T.str(100), projectId], x: [T.id(), excluded], ...roleParams });
    if (!r.length) throw new Bad('agent-not-in-project');
    return r[0].AgentId as string;
  }
  if (roles[0] === 'project-manager') {
    const m = await q(pool, `SELECT a.AgentId FROM core.Projects p JOIN core.Agents a ON a.AgentId = p.ManagerAgentId WHERE p.ProjectId = @p AND a.ProjectId = p.ProjectId AND a.IsDeleted = 0 AND a.ArchivedAt IS NULL AND a.Role IN (${roleList})`, { p: [T.str(100), projectId], ...roleParams });
    if (m.length) return m[0].AgentId as string;
  }
  const r = await q(pool, `SELECT TOP 1 AgentId FROM core.Agents WHERE ProjectId = @p AND IsDeleted = 0 AND ArchivedAt IS NULL AND (@x IS NULL OR AgentId <> @x) AND Role IN (${roleList})
    ORDER BY CASE Role ${roles.map((_, i) => `WHEN @r${i} THEN ${i}`).join(' ')} ELSE 9 END, CreatedAt`, { p: [T.str(100), projectId], x: [T.id(), excluded], ...roleParams });
  if (!r.length) throw new Bad(`${what}-agent-required`);
  return r[0].AgentId as string;
}

// Serialize creation within one project. Exact pending prompts are never queued twice.
async function guardPendingChat(tx: Tx, projectId: string, agentId: string, purpose: string, prompt: string) {
  const project = await q(tx, 'SELECT ProjectId FROM core.Projects WITH (UPDLOCK, ROWLOCK) WHERE ProjectId = @p', { p: [T.str(100), projectId] });
  if (!project.length) throw new Bad('project-not-found');
  const existing = await q(tx, `SELECT TOP 1 RequestId FROM work.ExecutionRequests
    WHERE AgentId = @a AND Purpose = @pu AND Prompt = @pr AND Status IN (N'prepared', N'sent')`,
    { a: [T.id(), agentId], pu: [T.str(20), purpose], pr: [T.text(), prompt] });
  if (existing.length) throw new Bad('request-already-prepared');
}

async function queueChat(pool: Pool | Tx, o: { purpose: string; agentId: string; refId: number; title: string; prompt: string }) {
  const r = await q(pool, `INSERT work.ExecutionRequests (TaskId, AgentId, Prompt, Purpose, RefId, Title) OUTPUT INSERTED.RequestId VALUES (NULL, @a, @p, @pu, @ref, @ti)`,
    { a: [T.id(), o.agentId], p: [T.text(), o.prompt], pu: [T.str(20), o.purpose], ref: [T.big(), o.refId], ti: [T.str(300), cut(o.title, 300)] });
  return Number(r[0].RequestId);
}
async function closeChatRequest(pool: Pool | Tx, purpose: string, refId: number, reply: string) {
  await q(pool, `UPDATE work.ExecutionRequests SET Status = N'result-recorded', ResultSummary = @s, ResultAt = SYSUTCDATETIME() WHERE Purpose = @pu AND RefId = @r AND Status IN (N'prepared', N'sent')`,
    { pu: [T.str(20), purpose], r: [T.big(), refId], s: [T.text(), cut(reply, 20000)] });
}
const CHAT_MODEL = 'chatgpt-conversation';
const chatDry = (prompt: string, agentId: string) => ({ dryRun: true, provider: CHAT_MODEL, model: null, isLocal: true, sentChars: prompt.length, preview: prompt, agentId });

// ---------------- AI Project Manager ----------------
const PLAN_SYSTEM = `You are the Project Manager of a software/business team. Reply with ONE JSON object only, no prose.
Schema: {"milestones":[{"title":str}],"tasks":[{"key":str,"title":str,"description":str,"objective":str,"priority":1-4,"milestone":str(title),"dependsOn":[key],"agentId":str(from the roster only, else null),"criteria":[str],"deliverables":[str]}],"notes":[str]}
Rules: 3-12 milestones max, at most 40 tasks, every task needs measurable acceptance criteria and a result it must produce, dependencies must reference task keys, choose agentId only from the given roster by specialty, do not repeat existing tasks. Write in the language of the goal.`;

export function validatePlan(raw: any, agentIds: Set<string>) {
  const warnings: string[] = [];
  if (!raw || !Array.isArray(raw.tasks) || !raw.tasks.length) throw new Bad('ai-plan-has-no-tasks');
  const milestones = (Array.isArray(raw.milestones) ? raw.milestones : []).slice(0, 12).map((m: any) => ({ title: cut(String(m?.title || '').trim(), 300) })).filter((m: any) => m.title);
  const mTitles = new Set(milestones.map((m: any) => m.title));
  const keys = new Set<string>();
  const tasks = raw.tasks.slice(0, 40).map((t: any, i: number) => {
    const key = String(t?.key || `t${i + 1}`); keys.add(key);
    let agentId = t?.agentId ? String(t.agentId) : null;
    if (agentId && !agentIds.has(agentId)) { warnings.push(`task "${t?.title}": unknown agent dropped`); agentId = null; }
    let milestone = t?.milestone ? String(t.milestone) : null;
    if (milestone && !mTitles.has(milestone)) { warnings.push(`task "${t?.title}": unknown milestone dropped`); milestone = null; }
    const pr = Number(t?.priority); 
    return { key, title: cut(String(t?.title || '').trim(), 300), description: cut(t?.description || '', 4000), objective: cut(t?.objective || '', 1000), priority: pr >= 1 && pr <= 4 ? pr : null,
      milestone, dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(String) : [], agentId, criteria: (Array.isArray(t?.criteria) ? t.criteria : []).slice(0, 8).map((c: any) => cut(String(c), 500)).filter(Boolean),
      deliverables: (Array.isArray(t?.deliverables) ? t.deliverables : []).slice(0, 6).map((c: any) => cut(String(c), 300)) };
  }).filter((t: any) => t.title);
  for (const t of tasks) {
    t.dependsOn = [...new Set(t.dependsOn)].filter((k: any) => { const good = keys.has(k) && k !== t.key; if (!good) warnings.push(`task "${t.title}": invalid dependency dropped`); return good; });
    if (!t.criteria.length) warnings.push(`task "${t.title}": no acceptance criteria (add before approving)`);
  }
  // cycle check (Kahn)
  const indeg = new Map<string, number>(tasks.map((t: any) => [t.key, t.dependsOn.length] as [string, number]));
  const queue = tasks.filter((t: any) => !t.dependsOn.length).map((t: any) => t.key); let seen = 0;
  while (queue.length) { const k = queue.shift()!; seen++; for (const t of tasks) if (t.dependsOn.includes(k)) { indeg.set(t.key, indeg.get(t.key)! - 1); if (indeg.get(t.key) === 0) queue.push(t.key); } }
  if (seen !== tasks.length) throw new Bad('ai-plan-has-a-dependency-cycle');
  return { plan: { milestones, tasks, notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(0, 10).map((n: any) => cut(String(n), 500)) }, warnings };
}

export async function planProject(pool: Pool, b: any) {
  const goal = String(b.goal || '').trim();
  if (goal.length < 10) throw new Bad('goal-too-short');
  const brief = await projectBrief(pool, b.projectId);
  if (!b.useProvider) {
    const agentId = await pickAgent(pool, b.projectId, b.agentId || null, ['project-manager', 'coordinator', 'owner'], 'project-manager');
    const data = { goal, project: { name: brief.project.Name, objective: brief.project.Objective, rules: brief.project.Rules }, roster: brief.agents.map((a: any) => ({ id: a.id, name: a.name, role: a.role, specialty: a.specialty })), existingTasks: brief.tasks.map((t: any) => t.title) };
    const prompt = fit(PLAN_SYSTEM, data, [popLast((d) => d.existingTasks), clip((d) => d.project.rules, (d, v) => (d.project.rules = v)), clip((d) => d.project.objective, (d, v) => (d.project.objective = v)), popLast((d) => d.roster)]);
    if (b.dryRun) return chatDry(prompt, agentId);
    return inTx(pool, async (tx) => {
      await guardPendingChat(tx, b.projectId, agentId, 'plan', prompt);
      const r = await q(tx, `INSERT ai.Plans (ProjectId, Goal, PlanJson, Status, Model, AgentId, Prompt) OUTPUT INSERTED.PlanId VALUES (@p, @g, N'{}', N'awaiting-reply', @m, @a, @pr)`,
        { p: [T.str(100), b.projectId], g: [T.text(), goal], m: [T.str(100), CHAT_MODEL], a: [T.id(), agentId], pr: [T.text(), prompt] });
      const planId = Number(r[0].PlanId);
      const requestId = await queueChat(tx, { purpose: 'plan', agentId, refId: planId, title: `خطة المشروع: ${goal.slice(0, 80)}`, prompt });
      return { planId, awaiting: true, agentId, requestId, prompt, warnings: [] as string[] };
    });
  }
  const user = JSON.stringify({ goal, project: brief.project, roster: brief.agents, existingTasks: brief.tasks });
  const res = await callAI(pool, 'plan', PLAN_SYSTEM, user, b);
  if (res?.dryRun) return res;
  const prov = await providerGet(pool);
  const { plan, warnings } = validatePlan(parseJson(res), new Set(brief.agents.map((a: any) => a.id)));
  const r = await q(pool, `INSERT ai.Plans (ProjectId, Goal, PlanJson, Warnings, Model) OUTPUT INSERTED.PlanId VALUES (@p, @g, @j, @w, @m)`,
    { p: [T.str(100), b.projectId], g: [T.text(), goal], j: [T.text(), JSON.stringify(plan)], w: [T.text(), JSON.stringify(warnings)], m: [T.str(100), prov?.model || null] });
  return { planId: Number(r[0].PlanId), warnings };
}

export async function plansList(pool: Pool, projectId: string | null) {
  return q(pool, `SELECT PlanId AS planId, ProjectId AS projectId, Goal AS goal, Status AS status, Model AS model, AgentId AS agentId, Prompt AS prompt, CreatedAt AS createdAt, AppliedAt AS appliedAt FROM ai.Plans WHERE (@p IS NULL OR ProjectId = @p) ORDER BY PlanId DESC`, { p: [T.str(100), projectId] });
}
export async function planGet(pool: Pool | Tx, id: number) {
  const r = await q(pool, `SELECT PlanId AS planId, ProjectId AS projectId, Goal AS goal, Status AS status, PlanJson AS planJson, Warnings AS warnings, Model AS model, AgentId AS agentId, Prompt AS prompt, CreatedAt AS createdAt, AppliedAt AS appliedAt FROM ai.Plans WHERE PlanId = @i`, { i: [T.big(), id] });
  if (!r.length) return null;
  return { ...r[0], plan: JSON.parse(r[0].planJson), warnings: JSON.parse(r[0].warnings || '[]'), planJson: undefined };
}
export async function planDecide(pool: Pool, b: any) {
  const st = b.approve ? 'approved' : 'rejected';
  const r = await q(pool, `UPDATE ai.Plans SET Status = @s, DecidedAt = SYSUTCDATETIME() OUTPUT INSERTED.PlanId WHERE PlanId = @i AND Status = N'draft'`, { i: [T.big(), b.planId], s: [T.str(20), st] });
  if (!r.length) throw new Bad('plan-not-in-draft');
  return { ok: true, status: st };
}

/** Applies the approved plan and its task graph in one Windows SQL transaction. */
export async function planApply(pool: Pool, b: any) {
  return inTx(pool, async (tx) => {
    const p = await planGet(tx, b.planId);
    if (!p) throw new Bad('plan-not-found');
    if (p.status === 'applied') throw new Bad('plan-already-applied');
    if (p.status !== 'approved') throw new Bad('plan-must-be-approved-first');
    const claim = await q(tx, `UPDATE ai.Plans SET Status = N'applied', AppliedAt = SYSUTCDATETIME()
      OUTPUT INSERTED.PlanId WHERE PlanId = @i AND Status = N'approved'`, { i: [T.big(), b.planId] });
    if (!claim.length) throw new Bad('plan-already-applied');

    const mid = new Map<string, number>();
    for (const m of p.plan.milestones) {
      await upsertMilestone(tx, { projectId: p.projectId, title: m.title });
      const r = await q(tx, 'SELECT TOP 1 MilestoneId FROM core.ProjectMilestones WHERE ProjectId = @p AND Title = @t ORDER BY MilestoneId DESC',
        { p: [T.str(100), p.projectId], t: [T.str(300), m.title] });
      if (!r.length) throw new Bad('plan-milestone-not-created');
      mid.set(m.title, Number(r[0].MilestoneId));
    }

    const ids = new Map<string, string>();
    const pending = [...p.plan.tasks];
    if (new Set(pending.map((t: any) => t.key)).size !== pending.length) throw new Bad('plan-task-keys-not-unique');
    while (pending.length) {
      const i = pending.findIndex((task: any) => task.dependsOn.every((key: string) => ids.has(key)));
      if (i < 0) throw new Bad('plan-dependency-unresolved');
      const [task] = pending.splice(i, 1);
      const result = await saveTaskInTx(tx, {
        projectId: p.projectId, title: task.title, description: task.description, objective: task.objective,
        priority: task.priority, assignedAgentId: task.agentId, criteria: task.criteria,
        dependsOn: task.dependsOn.map((key: string) => ids.get(key)),
        milestoneId: task.milestone ? mid.get(task.milestone) : null,
      });
      await q(tx, 'UPDATE work.Tasks SET PlanId = @pl WHERE TaskId = @t',
        { pl: [T.big(), b.planId], t: [T.str(150), result.taskId] });
      ids.set(task.key, result.taskId);
    }
    return { ok: true, created: ids.size, taskIds: [...ids.values()] };
  });
}

// ---------------- AI Supervisor ----------------
const SUP_SYSTEM = `You are a strict Supervisor reviewing engineering/business work. Judge ONLY from the evidence given. An agent saying "done" is NOT evidence.
Reply with ONE JSON object only: {"verdict":"approve"|"changes"|"escalate","criteria":[{"text":str,"met":"yes"|"no"|"unknown","reason":str}],"missing":[str],"conflicts":[str],"nextAction":str,"reasons":[str]}
Use "escalate" when a human decision is needed. Be concise.`;

export async function evidenceBundle(pool: Pool, taskId: string) {
  const d: any = await taskDetail(pool, taskId);
  if (!d) throw new Bad('task-not-found');
  const res = await q(pool, `SELECT TOP 5 ResultSummary AS result, ResultAt AS at FROM work.ExecutionRequests WHERE TaskId = @t AND ResultSummary IS NOT NULL ORDER BY RequestId DESC`, { t: [T.str(150), taskId] });
  const files = await q(pool, `SELECT TOP 10 FileName AS name FROM chat.Attachments WHERE TaskId = @t`, { t: [T.str(150), taskId] });
  const unverified = d.criteria.filter((c: any) => c.state !== 'verified');
  const confirmed = d.links.filter((l: any) => l.confirmed);
  return { d, results: res, files, gate: { criteriaTotal: d.criteria.length, unverified: unverified.map((c: any) => c.text), confirmedEvidence: confirmed.length, hasResult: res.length > 0 } };
}

function shapeReview(j: any, ev: any) {
  let verdict = ['approve', 'changes', 'escalate'].includes(j.verdict) ? j.verdict : 'escalate';
  const reasons: string[] = (Array.isArray(j.reasons) ? j.reasons : []).map((x: any) => cut(String(x), 300));
  let forced = false;
  // Deterministic gate: the reviewer (model or ChatGPT conversation) can never approve over unverified criteria or without confirmed evidence.
  if (verdict === 'approve' && (ev.gate.unverified.length || (!ev.gate.confirmedEvidence && !ev.d.criteria.length))) {
    verdict = 'changes'; forced = true;
    reasons.unshift(ev.gate.unverified.length ? `الشروط غير المثبتة: ${ev.gate.unverified.join('، ')}` : 'لا يوجد دليل مؤكد');
  }
  return { verdict, forced, gate: ev.gate, criteria: Array.isArray(j.criteria) ? j.criteria.slice(0, 20) : [], missing: (Array.isArray(j.missing) ? j.missing : []).slice(0, 10), conflicts: (Array.isArray(j.conflicts) ? j.conflicts : []).slice(0, 10), nextAction: cut(j.nextAction || '', 500), reasons: reasons.slice(0, 10) };
}

export async function supervisorAnalyze(pool: Pool, b: any) {
  const ev = await evidenceBundle(pool, b.taskId);
  const ud = { task: { title: ev.d.task.title, description: ev.d.task.description, objective: ev.d.task.objective, status: ev.d.task.status },
    criteria: ev.d.criteria.map((c: any) => ({ text: c.text, state: c.state, evidence: c.evidence })), links: ev.d.links.map((l: any) => ({ type: l.type, ref: l.ref, confirmed: !!l.confirmed, note: l.note })),
    reportedResults: ev.results.map((r: any) => r.result), files: ev.files.map((f: any) => f.name), reviews: ev.d.reviews.map((r: any) => ({ decision: r.decision, notes: r.notes })) };
  if (!b.useProvider) {
    const agentId = await pickAgent(pool, ev.d.task.projectId, b.agentId || null, ['supervisor', 'reviewer', 'project-manager'], 'supervisor', ev.d.task.agentId || null);
    const prompt = fit(SUP_SYSTEM, JSON.parse(JSON.stringify(ud)), [(d) => { const r = d.reportedResults; if (!r?.length) return false; const l = r.length - 1; if (String(r[l]).length > 400) { r[l] = String(r[l]).slice(0, Math.floor(String(r[l]).length * 0.6)); return true; } r.pop(); return true; }, popLast((d) => d.reviews), popLast((d) => d.files), popLast((d) => d.links), clip((d) => d.task.description, (d, v) => (d.task.description = v))]);
    if (b.dryRun) return chatDry(prompt, agentId);
    return inTx(pool, async (tx) => {
      await guardPendingChat(tx, ev.d.task.projectId, agentId, 'review', prompt);
      const r = await q(tx, `INSERT ai.Analyses (Kind, ProjectId, TaskId, ResultJson, Status, Model, AgentId, Prompt) OUTPUT INSERTED.AnalysisId VALUES (N'review', @p, @t, N'{}', N'awaiting-reply', @m, @a, @pr)`,
        { p: [T.str(100), ev.d.task.projectId], t: [T.str(150), b.taskId], m: [T.str(100), CHAT_MODEL], a: [T.id(), agentId], pr: [T.text(), prompt] });
      const analysisId = Number(r[0].AnalysisId);
      const requestId = await queueChat(tx, { purpose: 'review', agentId, refId: analysisId, title: `مراجعة: ${ev.d.task.title}`, prompt });
      return { analysisId, awaiting: true, agentId, requestId, prompt };
    });
  }
  const res = await callAI(pool, 'review', SUP_SYSTEM, JSON.stringify(ud), b);
  if (res?.dryRun) return res;
  const out = shapeReview(parseJson(res), ev);
  const prov = await providerGet(pool);
  const r = await q(pool, `INSERT ai.Analyses (Kind, ProjectId, TaskId, ResultJson, Summary, Model) OUTPUT INSERTED.AnalysisId VALUES (N'review', @p, @t, @j, @s, @m)`,
    { p: [T.str(100), ev.d.task.projectId], t: [T.str(150), b.taskId], j: [T.text(), JSON.stringify(out)], s: [T.str(1000), cut(`${out.verdict}: ${out.nextAction}`, 1000)], m: [T.str(100), prov?.model || null] });
  return { analysisId: Number(r[0].AnalysisId), ...out };
}
export async function analysesList(pool: Pool, f: { projectId?: string | null; taskId?: string | null; status?: string | null }) {
  const r = await q(pool, `SELECT TOP 100 AnalysisId AS analysisId, Kind AS kind, ProjectId AS projectId, TaskId AS taskId, Status AS status, ResultJson AS resultJson, Summary AS summary, Model AS model, SourceRef AS sourceRef, AgentId AS agentId, Prompt AS prompt, CreatedAt AS createdAt
    FROM ai.Analyses WHERE (@p IS NULL OR ProjectId = @p) AND (@t IS NULL OR TaskId = @t) AND (@s IS NULL OR Status = @s) ORDER BY AnalysisId DESC`, { p: [T.str(100), f.projectId || null], t: [T.str(150), f.taskId || null], s: [T.str(20), f.status || null] });
  return r.map((x: any) => ({ ...x, analysisId: Number(x.analysisId), result: JSON.parse(x.resultJson), resultJson: undefined }));
}

async function analysisGet(pool: Pool | Tx, id: number, lock = false) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Bad('analysis-not-found');
  const rows = await q(pool, `SELECT AnalysisId AS analysisId, Kind AS kind, ProjectId AS projectId, TaskId AS taskId, Status AS status, ResultJson AS resultJson, SourceRef AS sourceRef, AgentId AS agentId, CreatedAt AS createdAt FROM ai.Analyses ${lock ? 'WITH (UPDLOCK, ROWLOCK)' : ''} WHERE AnalysisId = @i`, { i: [T.big(), id] });
  return rows.length ? { ...rows[0], result: JSON.parse(rows[0].resultJson) } : null;
}

/** Human decision on a proposal. Accepting a review applies it through the normal gated task functions. */
export async function analysisDecide(pool: Pool, b: any) {
  if (typeof b.accept !== 'boolean') throw new Bad('invalid-decision');
  return inTx(pool, async (tx) => {
    const a = await analysisGet(tx, Number(b.analysisId), true);
    if (!a) throw new Bad('analysis-not-found');
    if (a.status !== 'proposed') throw new Bad('analysis-already-decided');
    if (b.accept) {
      if (a.kind === 'review') {
        const rows = await q(tx, "SELECT ProjectId, Status, AssignedAgentId FROM work.Tasks WITH (UPDLOCK, ROWLOCK) WHERE TaskId = @t AND Origin = N'ui'", { t: [T.str(150), a.taskId] });
        const task = rows[0];
        if (!task || String(task.ProjectId).toLowerCase() !== String(a.projectId).toLowerCase()) throw new Bad('review-task-outside-project');
        if (task.Status !== 'needs-review') throw new Bad('task-not-awaiting-review');
        const later = await q(tx, 'SELECT TOP 1 ReviewId FROM work.TaskReviews WHERE TaskId = @t AND CreatedAt >= @at', { t: [T.str(150), a.taskId], at: [T.time(), a.createdAt] });
        if (later.length) throw new Bad('review-proposal-stale');
        const r = a.result;
        if (!['approve','changes','escalate'].includes(r.verdict)) throw new Bad('invalid-decision');
        const notes = [...(Array.isArray(r.reasons) ? r.reasons : []), r.nextAction].filter(Boolean).join(' — ').slice(0, 1500);
        if (r.verdict === 'escalate') {
          await notify(tx, { projectId: a.projectId, to: null, taskId: a.taskId, kind: 'question', body: 'المشرف يصعّد: ' + notes, auto: true });
        } else {
          await reviewTaskInTx(tx, { taskId: a.taskId, reviewerId: a.agentId || null, decision: r.verdict === 'approve' ? 'approved' : 'changes-requested', notes });
        }
      } else if (a.kind === 'extract') {
        for (const k of a.result.items || []) {
          const confirmed = await q(tx, "SELECT TOP 1 KnowledgeId FROM memory.KnowledgeRecords WITH (UPDLOCK, HOLDLOCK) WHERE ProjectId = @p AND AgentId IS NULL AND Kind = @k AND Title = @t AND Certainty = N'confirmed'", { p: [T.str(100), a.projectId], k: [T.str(20), k.kind], t: [T.str(300), cut(String(k.title).trim(), 300)] });
          if (!confirmed.length) await upsertKnowledge(tx, { projectId: a.projectId, kind: k.kind, title: k.title, body: k.body, certainty: 'assumed', source: a.sourceRef || 'ai-extract' });
        }
      }
    }
    await q(tx, 'UPDATE ai.Analyses SET Status = @s, DecidedAt = SYSUTCDATETIME() WHERE AnalysisId = @i', { i: [T.big(), b.analysisId], s: [T.str(20), b.accept ? 'accepted' : 'dismissed'] });
    return { ok: true };
  });
}

// ---------------- advice (next action / plan updates) ----------------
const ADV_SYSTEM = `You are a Project Manager reviewing progress. Reply with ONE JSON object: {"summary":str,"actions":[{"title":str,"why":str,"taskKey":str|null}],"planUpdates":[{"change":str,"why":str}],"risks":[str]}. Base everything on the data given; if data is thin say so.`;
export async function projectAdvice(pool: Pool, b: any) {
  const brief = await projectBrief(pool, b.projectId);
  const tasks = await q(pool, `SELECT TaskId AS id, Title AS title, Status AS status, Priority AS priority, Deadline AS deadline FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' ORDER BY CreatedAt`, { p: [T.str(100), b.projectId] });
  const issues = await q(pool, `SELECT Title AS title, Status AS status FROM memory.Issues WHERE ProjectId = @p`, { p: [T.str(100), b.projectId] });
  if (!b.useProvider) {
    const agentId = await pickAgent(pool, b.projectId, b.agentId || null, ['project-manager', 'coordinator', 'owner'], 'project-manager');
    const data = { project: { name: brief.project.Name, objective: brief.project.Objective }, tasks: tasks.map((t: any) => ({ t: t.title, s: t.status, p: t.priority, d: t.deadline })), issues };
    const prompt = fit(ADV_SYSTEM, data, [popLast((d) => d.issues), (d) => { const done = d.tasks.findIndex((x: any) => x.s === 'completed' || x.s === 'cancelled'); if (done < 0) return false; d.tasks.splice(done, 1); return true; }, popLast((d) => d.tasks)]);
    if (b.dryRun) return chatDry(prompt, agentId);
    return inTx(pool, async (tx) => {
      await guardPendingChat(tx, b.projectId, agentId, 'advice', prompt);
      const r = await q(tx, `INSERT ai.Analyses (Kind, ProjectId, ResultJson, Status, Model, AgentId, Prompt) OUTPUT INSERTED.AnalysisId VALUES (N'advice', @p, N'{}', N'awaiting-reply', @m, @a, @pr)`,
        { p: [T.str(100), b.projectId], m: [T.str(100), CHAT_MODEL], a: [T.id(), agentId], pr: [T.text(), prompt] });
      const analysisId = Number(r[0].AnalysisId);
      const requestId = await queueChat(tx, { purpose: 'advice', agentId, refId: analysisId, title: 'مراجعة تقدم المشروع', prompt });
      return { analysisId, awaiting: true, agentId, requestId, prompt };
    });
  }
  const res = await callAI(pool, 'advice', ADV_SYSTEM, JSON.stringify({ project: brief.project, tasks, issues }), b);
  if (res?.dryRun) return res;
  const j = parseJson(res); const prov = await providerGet(pool);
  const r = await q(pool, `INSERT ai.Analyses (Kind, ProjectId, ResultJson, Summary, Model) OUTPUT INSERTED.AnalysisId VALUES (N'advice', @p, @j, @s, @m)`,
    { p: [T.str(100), b.projectId], j: [T.text(), JSON.stringify(j)], s: [T.str(1000), cut(j.summary || '', 1000)], m: [T.str(100), prov?.model || null] });
  return { analysisId: Number(r[0].AnalysisId), ...j };
}

// ---------------- knowledge extraction from provided text ----------------
const EXT_SYSTEM = `Extract durable project knowledge from the text. Reply with ONE JSON object: {"items":[{"kind":"rule"|"fact"|"solution"|"lesson","title":str,"body":str}]}. Only facts stated in the text; max 8 items; never invent.`;
function shapeExtract(j: any) {
  const items = (Array.isArray(j.items) ? j.items : []).slice(0, 8).filter((x: any) => x?.title && x?.body && ['rule', 'fact', 'solution', 'lesson'].includes(x.kind)).map((x: any) => ({ kind: x.kind, title: cut(String(x.title), 300), body: cut(String(x.body), 2000) }));
  if (!items.length) throw new Bad('ai-extracted-nothing');
  return items;
}
export async function extractKnowledge(pool: Pool, b: any) {
  const text = String(b.text || '').trim();
  if (text.length < 20) throw new Bad('text-too-short');
  if (!b.useProvider) {
    const agentId = await pickAgent(pool, b.projectId, b.agentId || null, ['project-manager', 'researcher', 'supervisor', 'coordinator', 'owner'], 'knowledge');
    const room = CHAT_LIMIT - EXT_SYSTEM.length - CHAT_FOOT.length - 60;
    const prompt = `${EXT_SYSTEM}${CHAT_FOOT}\n\n## النص\n${text.slice(0, Math.max(200, room))}`;
    if (b.dryRun) return chatDry(prompt, agentId);
    return inTx(pool, async (tx) => {
      await guardPendingChat(tx, b.projectId, agentId, 'extract', prompt);
      const r = await q(tx, `INSERT ai.Analyses (Kind, ProjectId, TaskId, ResultJson, Status, Model, SourceRef, AgentId, Prompt) OUTPUT INSERTED.AnalysisId VALUES (N'extract', @p, @t, N'{}', N'awaiting-reply', @m, @sr, @a, @pr)`,
        { p: [T.str(100), b.projectId], t: [T.str(150), b.taskId || null], m: [T.str(100), CHAT_MODEL], sr: [T.str(300), cut(b.sourceRef || 'provided text', 300)], a: [T.id(), agentId], pr: [T.text(), prompt] });
      const analysisId = Number(r[0].AnalysisId);
      const requestId = await queueChat(tx, { purpose: 'extract', agentId, refId: analysisId, title: 'استخراج معرفة', prompt });
      return { analysisId, awaiting: true, agentId, requestId, prompt, truncated: text.length > room };
    });
  }
  const res = await callAI(pool, 'extract', EXT_SYSTEM, text.slice(0, 16000), b);
  if (res?.dryRun) return res;
  const items = shapeExtract(parseJson(res)); const prov = await providerGet(pool);
  const r = await q(pool, `INSERT ai.Analyses (Kind, ProjectId, TaskId, ResultJson, Summary, Model, SourceRef) OUTPUT INSERTED.AnalysisId VALUES (N'extract', @p, @t, @j, @s, @m, @sr)`,
    { p: [T.str(100), b.projectId], t: [T.str(150), b.taskId || null], j: [T.text(), JSON.stringify({ items })], s: [T.str(1000), `${items.length} items`], m: [T.str(100), prov?.model || null], sr: [T.str(300), cut(b.sourceRef || 'provided text', 300)] });
  return { analysisId: Number(r[0].AnalysisId), items };
}

/** The human pastes the ChatGPT conversation's reply. It is parsed and validated here; nothing is applied until approved/accepted. */
export async function ingestReply(pool: Pool, b: any) {
  const reply = String(b.reply || '').trim();
  if (reply.length < 2) throw new Bad('reply-required');
  const id = Number(b.id);
  if (b.kind === 'plan') {
    const p = await planGet(pool, id);
    if (!p) throw new Bad('plan-not-found');
    if (p.status !== 'awaiting-reply') throw new Bad('not-awaiting-reply');
    const brief = await projectBrief(pool, p.projectId);
    const { plan, warnings } = validatePlan(parseJson(reply), new Set(brief.agents.map((a: any) => a.id)));
    return inTx(pool, async (tx) => {
    const c = await q(tx, `UPDATE ai.Plans SET PlanJson = @j, Warnings = @w, Status = N'draft' OUTPUT INSERTED.PlanId WHERE PlanId = @i AND Status = N'awaiting-reply'`, { i: [T.big(), id], j: [T.text(), JSON.stringify(plan)], w: [T.text(), JSON.stringify(warnings)] });
    if (!c.length) throw new Bad('not-awaiting-reply');
    await closeChatRequest(tx, 'plan', id, reply);
    return { ok: true, planId: id, status: 'draft', warnings, tasks: plan.tasks.length };
    });
  }
  const a: any = await analysisGet(pool, id);
  if (!a || a.kind !== b.kind) throw new Bad('analysis-not-found');
  if (a.status !== 'awaiting-reply') throw new Bad('not-awaiting-reply');
  let result: any, summary: string;
  if (a.kind === 'review') { const out = shapeReview(parseJson(reply), await evidenceBundle(pool, a.taskId)); result = out; summary = cut(`${out.verdict}: ${out.nextAction}`, 1000) || ""; }
  else if (a.kind === 'extract') { const items = shapeExtract(parseJson(reply)); result = { items }; summary = `${items.length} items`; }
  else { const j = parseJson(reply); result = j; summary = cut(j.summary || '', 1000) || ""; }
  return inTx(pool, async (tx) => {
  const c = await q(tx, `UPDATE ai.Analyses SET ResultJson = @j, Summary = @s, Status = N'proposed' OUTPUT INSERTED.AnalysisId WHERE AnalysisId = @i AND Status = N'awaiting-reply'`, { i: [T.big(), id], j: [T.text(), JSON.stringify(result)], s: [T.str(1000), summary] });
  if (!c.length) throw new Bad('not-awaiting-reply');
  await closeChatRequest(tx, a.kind, id, reply);
  return { ok: true, analysisId: id, status: 'proposed', ...(a.kind === 'review' ? { verdict: result.verdict, forced: result.forced } : {}) };
  });
}

// ---------------- execution results (Goal → Plan → Task → Run → Result → Review) ----------------
export async function recordResult(pool: Pool, b: any) {
  const summary = String(b.summary || '').trim();
  if (!summary) throw new Bad('result-summary-required');
  if (!b.taskId && !b.requestId) throw new Bad('no-sent-execution-for-this-task');
  return inTx(pool, async (tx) => {
    const params: Record<string, [any, any]> = { r: [T.big(), b.requestId || null], t: [T.str(150), b.taskId || null] };
    const selected = await q(tx, "SELECT TOP 1 RequestId, TaskId FROM work.ExecutionRequests WHERE TaskId IS NOT NULL AND (@r IS NULL OR RequestId = @r) AND (@t IS NULL OR TaskId = @t) AND Status IN (N'sent', N'result-recorded') ORDER BY RequestId DESC", params);
    if (!selected.length) throw new Bad('no-sent-execution-for-this-task');
    const taskId = selected[0].TaskId;
    const task = await q(tx, "SELECT TaskId FROM work.Tasks WITH (UPDLOCK, ROWLOCK) WHERE TaskId = @t AND Origin = N'ui'", { t: [T.str(150), taskId] });
    if (!task.length) throw new Bad('task-not-found');
    const key: Record<string, [any, any]> = { r: [T.big(), selected[0].RequestId], t: [T.str(150), taskId] };
    const rows = await q(tx, 'SELECT Status, ResultSummary FROM work.ExecutionRequests WITH (UPDLOCK, ROWLOCK) WHERE RequestId = @r AND TaskId = @t', key);
    const req = rows[0];
    if (!req || !['sent','result-recorded'].includes(req.Status)) throw new Bad('request-not-sent');
    if (req.Status === 'result-recorded') {
      if (req.ResultSummary !== summary) throw new Bad('result-already-recorded');
      return { ok: true, taskId, unchanged: true };
    }
    await q(tx, "UPDATE work.ExecutionRequests SET ResultSummary = @s, ResultAt = SYSUTCDATETIME(), Status = N'result-recorded' WHERE RequestId = @r AND TaskId = @t", { ...key, s: [T.text(), summary] });
    await q(tx, "INSERT work.TaskEvents (TaskId, Kind, Message) VALUES (@t, N'result', @m)", { t: [T.str(150), taskId], m: [T.str(1000), 'agent-reported: ' + cut(summary, 300)] });
    if (b.toReview === true) await setStatusInTx(tx, { taskId, status: 'needs-review', note: 'result recorded' });
    return { ok: true, taskId };
  });
}

export async function trail(pool: Pool, taskId: string) {
  const d: any = await taskDetail(pool, taskId);
  if (!d) return null;
  const proj = await q(pool, `SELECT Name, Objective FROM core.Projects WHERE ProjectId = @p`, { p: [T.str(100), d.task.projectId] });
  const plan = d.task.planId ? await q(pool, 'SELECT PlanId AS planId, Goal AS goal FROM ai.Plans WHERE PlanId = @i', { i: [T.big(), d.task.planId] }) : [];
  const runs = await q(pool, `SELECT RequestId AS requestId, Status AS status, CreatedAt AS createdAt, SentAt AS sentAt, ConversationId AS conversationId, ResultSummary AS result, ResultAt AS resultAt FROM work.ExecutionRequests WHERE TaskId = @t ORDER BY RequestId`, { t: [T.str(150), taskId] });
  return { goal: plan[0]?.goal || proj[0]?.Objective || null, project: proj[0]?.Name, plan: plan[0] || null, task: d.task, runs, evidence: d.links, reviews: d.reviews };
}
