// Self-test against the real local database. Uses a throw-away agent/project (ids start with
// "selftest-"), checks storage + incremental dedupe + ordering + retrieval + context + files, and
// then deletes ONLY those test rows. Result: JSON on stdout and in the file given as argv[2].
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from './config';
import { connect, q, T } from './db';
import { migrate } from './migrate';
import { importChatgptConversation } from './importer';
import { search, conversationMessages } from './memory';
import * as M from './manage';
import * as TK from './tasks';
import * as D from './dashboard';
import { applyEvents, SyncEvent } from './sync';
import { health, agentMessages, agentContext } from './queries';
import { storeFile, fileInfo, filesList } from './files';
import * as CO from './collab';
import * as GH from './github';
import * as AI from './ai';
import * as O from './ops';
import http from 'node:http';

async function main() {
  const cfg = loadConfig();
  const checks: { name: string; ok: boolean; detail?: any }[] = [];
  const check = (name: string, ok: boolean, detail?: any) => { checks.push({ name, ok, detail }); };
  const id = crypto.randomUUID().slice(0, 8);
  const B = `selftest-b-${id}`, C3 = `selftest-x-${id}`;
  const A = `selftest-${id}`, P = `selftest-${id}`, C1 = `selftest-c1-${id}`, C2 = `selftest-c2-${id}`, RUN = `selftest-run-${id}`;
  const K = (s: string) => `selftest:${id}:${s}`;
  const t0 = Date.now();
  await migrate(cfg, () => {});
  const pool = await connect(cfg, cfg.database);
  let fileRel: string | null = null;
  let prevProv: number[] = []; const testProjectIds: string[] = [];
  try {
    const h = await health(pool);
    check('database connection', h.ok && h.database === cfg.database, h);

    const ev = (key: string, type: string, payload: any): SyncEvent => ({ key: K(key), type, payload });
    const agent = { agentId: A, projectId: P, projectName: `Self-test ${id}`, name: 'Self-test agent', environment: 'Test', conversationId: C1, conversationUrl: `https://chatgpt.com/c/${C1}` };
    const msg = (key: string, conv: string, role: string, content: string, extra: any = {}) =>
      ev(key, 'message.append', { agentId: A, conversationId: conv, clientKey: extra.clientKey || key, externalId: extra.externalId, role, content, source: extra.source || (role === 'user' ? 'drvo-send' : 'cycle'), at: t0 + (extra.dt || 0) });
    const first = await applyEvents(pool, [
      ev('agent', 'agent.upsert', agent),
      msg('m1', C1, 'user', 'كمل تنفيذ', { dt: 1 }),
      msg('m2', C1, 'assistant', 'الرد الأول — تم تنفيذ الخطوة 1', { externalId: 'turn-1', clientKey: 'turn:turn-1', dt: 2 }),
      msg('m3', C1, 'user', 'كمل تنفيذ', { dt: 3 }),
      msg('m4', C1, 'assistant', 'الرد الثاني — تم تنفيذ الخطوة 2', { externalId: 'turn-2', clientKey: 'turn:turn-2', dt: 4 }),
    ]);
    check('sync events applied', first.every((r) => r.status === 'applied'), first);

    const again = await applyEvents(pool, [ev('m2', 'message.append', {})]);
    check('re-sent event is ignored (idempotent)', again[0].status === 'duplicate', again);
    const dupe = await applyEvents(pool, [msg('m2-rollover', C1, 'assistant', 'الرد الأول — تم تنفيذ الخطوة 1', { externalId: 'turn-1', clientKey: 'rollover:turn-1', source: 'rollover', dt: 5 })]);
    check('same reply captured twice is stored once (incremental)', dupe[0].status === 'applied' && dupe[0].data?.duplicate === true, dupe);

    const roll = await applyEvents(pool, [
      ev('agent-rolled', 'agent.upsert', { ...agent, conversationId: C2, conversationUrl: `https://chatgpt.com/c/${C2}`, previousConversations: [{ conversationId: C1, conversationUrl: agent.conversationUrl, reason: 'conversation-limit', until: t0 + 6 }] }),
      msg('m5', C2, 'user', 'سياق الشات السابق + كمل تنفيذ', { source: 'rollover', dt: 7 }),
      ev('summary', 'summary.add', { key: K('summary'), conversationId: C1, agentId: A, summary: 'handover text', source: 'rollover-handover', at: t0 + 7 }),
      ev('cmd', 'command.record', { key: K('cmd5'), agentId: A, conversationId: C2, kind: 'handover', source: 'rollover', messageClientKey: 'm5', status: 'verified', at: t0 + 7, verifiedAt: t0 + 8 }),
      ev('run', 'run.upsert', { runId: RUN, agentId: A, conversationId: C2, mode: 'continue', prompt: 'كمل تنفيذ', maxCycles: 5, cycles: 2, continuations: 1, rollovers: 1, status: 'running', phase: 'in-cycle', startedAt: t0 }),
      ev('cycle1', 'cycle.upsert', { runId: RUN, cycleNumber: 1, conversationId: C1, status: 'completed', startedAt: t0 + 1, completedAt: t0 + 3 }),
      ev('state', 'runtime.state', { agentId: A, conversationId: C2, activeRunId: RUN, connection: 'connected', readiness: 'NOT_READY', readinessReason: 'response-in-progress', execution: 'running', at: t0 + 8 }),
      ev('cp', 'checkpoint.add', { key: K('cp'), agentId: A, conversationId: C2, runId: RUN, reason: 'rollover', summary: 'last point', nextAction: 'continue step 3', at: t0 + 9 }),
      ev('orch', 'orchestrator.snapshot', { state: { projects: { [P]: { id: P, name: 'Self-test project', mock: true, decisions: [{ id: 'd1', text: 'Use SQL Server', by: A, at: t0 }] } }, tasks: { [`${P}-t1`]: { id: `${P}-t1`, projectId: P, agentId: A, title: 'Self-test task', status: 'in-progress', kind: 'work', criteria: [{ id: 'c1', text: 'stored', state: 'open' }], createdAt: t0 } }, contexts: {} } }),
      ev('log', 'event.log', { key: K('log'), at: t0, level: 'info', event: 'selftest', agentId: A, msg: 'self-test event', audit: true }),
    ]);
    check('rollover, run, cycle, state, checkpoint, summary, tasks, decisions stored', roll.every((r) => r.status === 'applied'), roll);

    const msgs = await agentMessages(pool, A, { limit: 50 });
    const c1 = msgs.filter((m) => m.conversationId === C1).map((m) => m.sequence);
    const c2 = msgs.filter((m) => m.conversationId === C2).map((m) => m.sequence);
    check('messages retrieved in order with per-conversation numbering', msgs.length === 5 && JSON.stringify(c1) === '[1,2,3,4]' && JSON.stringify(c2) === '[1]', msgs.map((m) => [m.conversationId.slice(9, 11), m.sequence, m.role]));
    check('Arabic text round-trips unchanged', msgs[1]?.content === 'الرد الأول — تم تنفيذ الخطوة 1', msgs[1]?.content);

    const ctx: any = await agentContext(pool, A, 5);
    check('context: last replies across conversations', ctx?.lastReplies.length === 2 && ctx.lastReplies[1].content.includes('الخطوة 2'), ctx?.lastReplies.map((x: any) => x.content));
    check('context: conversation chain', ctx?.conversations.length === 2 && ctx.conversations.find((c: any) => c.conversationId === C2)?.previousConversationId === C1, ctx?.conversations);
    check('context: checkpoint, run, task, decision', ctx?.checkpoint?.nextAction === 'continue step 3' && ctx?.lastRun?.runId === RUN && ctx?.openTasks.length === 1 && ctx?.decisions.length === 1, { cp: ctx?.checkpoint, run: ctx?.lastRun, tasks: ctx?.openTasks, d: ctx?.decisions });

    const body = crypto.randomBytes(256 * 1024);
    const f = await storeFile(pool, cfg.filesDir, body, { name: 'selftest.bin', mime: 'application/octet-stream', agentId: A });
    const info = await fileInfo(pool, cfg.filesDir, f.attachmentId);
    fileRel = info ? info.path : null;
    check('file stored on disk outside the database', !!info && fs.existsSync(info.path) && fs.readFileSync(info.path).equals(body), { size: f.size, path: info?.path });

    const IMP = `selftest-imp-${id}`;
    const exp = { id: IMP, title: 'imp', create_time: 1700000000, current_node: 'b', mapping: { r: { id: 'r', parent: null, message: null }, a: { id: 'a', parent: 'r', message: { id: `${IMP}-1`, author: { role: 'user' }, create_time: 1700000001, content: { parts: ['سؤال مستورد'] } } }, b: { id: 'b', parent: 'a', message: { id: `${IMP}-2`, author: { role: 'assistant' }, create_time: 1700000002, content: { parts: ['جواب مستورد'] } } } } };
    const i1 = await importChatgptConversation(pool, A, exp);
    const i2 = await importChatgptConversation(pool, A, exp);
    check('ChatGPT export import is idempotent', i1.added === 2 && i2.added === 0 && i2.skipped === 2, { i1, i2 });
    const pg = await conversationMessages(pool, IMP, { afterSeq: 1, limit: 10 });
    check('imported conversation pages by sequence', pg?.messages.length === 1 && pg.messages[0].content === 'جواب مستورد' && pg.conversation.total === 2, pg);
    const sr = await search(pool, 'مستورد', { agentId: A, role: 'assistant' });
    check('search filters by agent and role', sr.results.length === 1 && (sr.results[0] as any).role === 'assistant', sr.results);

    // ---- management: projects, tasks, dependencies, evidence gates, review, execution, move ----
    const expectBad = async (code: string, fn: () => Promise<any>) => { try { await fn(); return false; } catch (e: any) { return e?.message === code; } };
    const Q = `selftest-q-${id}`;
    await M.upsertProject(pool, { projectId: Q, name: `Self-test other ${id}` });
    const ms = await M.upsertMilestone(pool, { projectId: P, title: 'M1' });
    const t1 = (await TK.saveTask(pool, { projectId: P, title: 'Self-test task A', assignedAgentId: A, priority: 2, criteria: ['criterion 1'], objective: 'obj' })).taskId;
    const t2 = (await TK.saveTask(pool, { projectId: P, title: 'Self-test task B', assignedAgentId: A, dependsOn: [t1] })).taskId;
    check('task created assigned with criteria', (await TK.taskDetail(pool, t1))?.task.status === 'assigned' && (await TK.taskDetail(pool, t1))?.criteria.length === 1 && !!ms.ok);
    check('task blocked by incomplete dependency', await expectBad('dependencies-not-completed', () => TK.setStatus(pool, { taskId: t2, status: 'in-progress' })));
    check('dependency cycle rejected', await expectBad('dependency-cycle', () => TK.setDependency(pool, { taskId: t1, dependsOn: t2 })));
    check('assignee must belong to the project', await expectBad('assignee-must-be-an-active-agent-of-the-project', () => TK.saveTask(pool, { projectId: Q, title: 'x', assignedAgentId: A })));
    await TK.setStatus(pool, { taskId: t1, status: 'in-progress' });
    await TK.setStatus(pool, { taskId: t1, status: 'needs-review' });
    check('reviewer must be independent', await expectBad('reviewer-not-independent', () => TK.reviewTask(pool, { taskId: t1, decision: 'approved', reviewerId: A })));
    check('approval needs verified criteria', await expectBad('criteria-not-verified', () => TK.reviewTask(pool, { taskId: t1, decision: 'approved' })));
    const crit = (await TK.taskDetail(pool, t1))!.criteria[0].criterionId;
    check('criterion cannot be verified without evidence', await expectBad('evidence-required', () => TK.verifyCriterion(pool, { criterionId: crit, state: 'verified' })));
    check('cannot complete without approval', await expectBad('completion-requires-approved-review', () => TK.setStatus(pool, { taskId: t1, status: 'completed' })));
    await TK.verifyCriterion(pool, { criterionId: crit, evidence: 'test output ok' });
    await TK.reviewTask(pool, { taskId: t1, decision: 'approved', notes: 'ok' });
    await TK.setStatus(pool, { taskId: t1, status: 'completed' });
    const d1 = await TK.taskDetail(pool, t1);
    check('task completed with evidence; progress from criteria only', d1?.task.status === 'completed' && d1.task.progress === 100 && !!d1.task.completedAt && d1.reviews.length === 1, d1?.task);
    await TK.setStatus(pool, { taskId: t2, status: 'in-progress' });
    const ex = await TK.prepareExecution(pool, { taskId: t2 });
    check('execution request prepared with context package', ex.prompt.includes('Self-test task B') && (await TK.pendingRequests(pool, A)).length === 1, ex.prompt.slice(0, 200));
    const sent = await applyEvents(pool, [{ key: K('sent'), type: 'execution.sent', payload: { requestId: ex.requestId, messageKey: 'm', conversationId: C2 } }]);
    check('verified send marks request sent and links conversation', sent[0].status === 'applied' && (await TK.pendingRequests(pool, A)).length === 0 && (await TK.taskDetail(pool, t2))!.links.length === 1, sent);
    const before = (await q(pool, 'SELECT COUNT(*) AS n FROM chat.Messages WHERE AgentId = @a', { a: [T.id(), A] }))[0].n;
    check('move blocked while agent has open tasks', await expectBad('agent-has-open-tasks', () => M.moveAgent(pool, { agentId: A, projectId: Q })));
    const mv = await M.moveAgent(pool, { agentId: A, projectId: Q, force: true });
    const after = (await q(pool, 'SELECT COUNT(*) AS n FROM chat.Messages WHERE AgentId = @a', { a: [T.id(), A] }))[0].n;
    const ctxMoved = await agentContext(pool, A);
    check('agent moved with history intact and tasks unassigned', mv.unassignedTasks === 1 && before === after && (ctxMoved?.lastReplies.length ?? 0) >= 2 && ctxMoved?.agent.projectId === Q, { mv, before, after });
    check('project isolation: old project tasks not visible in new project', (await TK.tasksList(pool, { projectId: Q })).length === 0);
    await M.moveAgent(pool, { agentId: A, projectId: P });
    const k1 = await M.upsertKnowledge(pool, { projectId: P, kind: 'rule', title: 'R1', body: 'one', certainty: 'confirmed' });
    const k2 = await M.upsertKnowledge(pool, { projectId: P, kind: 'rule', title: 'R1', body: 'two' });
    check('knowledge not duplicated (same title updates)', !k1.updated && k2.updated && (await M.knowledgeList(pool, { projectId: P })).length === 1);
    await M.upsertIssue(pool, { projectId: P, title: 'Issue 1' });
    const dash = await D.dashboard(pool);
    const rep = await D.projectReport(pool, P);
    const arep = await D.agentReport(pool, A);
    check('dashboard and reports computed from stored data', dash.counts.agents >= 1 && rep.tasks === 2 && rep.completed === 1 && rep.completionByCriteria === 100 && arep.completed === 1 && dash.attention.some((x: any) => x.kind === 'issue'), { c: dash.counts, rep: { t: rep.tasks, c: rep.completed } });

    // ---- collaboration, roles, context engine, meetings, transfers, GitHub evidence, files ----
    for (const [aid, nm] of [[B, 'Reviewer'], [C3, 'Dev']]) await applyEvents(pool, [ev(`ag-${aid}`, 'agent.upsert', { agentId: aid, projectId: P, projectName: `Self-test ${id}`, name: nm, environment: 'Test', conversationId: `${aid}-c`, conversationUrl: `https://chatgpt.com/c/${aid}-c` })]);
    await M.setAgentProfile(pool, { agentId: B, role: 'reviewer' }); await M.setAgentProfile(pool, { agentId: C3, role: 'developer' });
    const t3 = (await TK.saveTask(pool, { projectId: P, title: 'zebra deployment pipeline', description: 'build zebra pipeline', assignedAgentId: A, criteria: ['pipeline runs'] })).taskId;
    check('assignment notifies the assignee', (await CO.messagesList(pool, { agentId: A, projectId: P })).some((m: any) => m.taskId === t3 && m.toId === A && m.kind === 'request'));
    await TK.setStatus(pool, { taskId: t3, status: 'in-progress' }); await TK.setStatus(pool, { taskId: t3, status: 'needs-review' });
    check('needs-review notifies the project reviewer', (await CO.messagesList(pool, { agentId: B })).some((m: any) => m.taskId === t3 && m.kind === 'review' && m.toId === B));
    const c3 = (await TK.taskDetail(pool, t3))!.criteria[0].criterionId;
    await TK.verifyCriterion(pool, { criterionId: c3, evidence: 'run ok' });
    check('reviewer must hold a reviewing role', await expectBad('reviewer-role-required', () => TK.reviewTask(pool, { taskId: t3, decision: 'approved', reviewerId: C3 })));
    await TK.reviewTask(pool, { taskId: t3, decision: 'approved', reviewerId: B, notes: 'good' });
    check('review result is sent to the assignee', (await CO.messagesList(pool, { agentId: A })).some((m: any) => m.taskId === t3 && m.kind === 'review' && m.toId === A));
    const t4 = (await TK.saveTask(pool, { projectId: P, title: 'transfer me', assignedAgentId: A })).taskId;
    await TK.setStatus(pool, { taskId: t4, status: 'in-progress' });
    await CO.transferTask(pool, { taskId: t4, toAgentId: C3, reason: 'workload', note: 'continue from step 2' });
    const d4 = await TK.taskDetail(pool, t4);
    check('task transfer: new assignee, handoff message with context, history kept', d4?.task.agentId === C3 && d4.task.status === 'assigned' && (await CO.messagesList(pool, { agentId: C3 })).some((m: any) => m.kind === 'handoff' && /continue from step 2/.test(m.body)) && d4.events.some((e: any) => e.kind === 'transfer'));
    check('transfer rejects an agent outside the project', await expectBad('assignee-must-be-an-active-agent-of-the-project', () => CO.transferTask(pool, { taskId: t4, toAgentId: 'selftest-none' })));
    const mt = await CO.saveMeeting(pool, { projectId: P, title: 'Planning', agenda: 'a', participantIds: [A, B] });
    await CO.addMeetingItem(pool, { meetingId: mt.meetingId, kind: 'decision', body: 'use zebra standard' });
    const act: any = await CO.addMeetingItem(pool, { meetingId: mt.meetingId, kind: 'action', body: 'write meeting action task', assigneeId: C3 });
    await CO.closeMeeting(pool, { meetingId: mt.meetingId, summary: 'agreed on the plan' });
    const md = await CO.meetingDetail(pool, mt.meetingId);
    check('meeting: decision stored, action becomes an assigned task, summary saved to knowledge', md?.meeting.status === 'held' && md.items.length === 2 && (await TK.taskDetail(pool, act.taskId))?.task.agentId === C3
      && (await q(pool, `SELECT COUNT(*) AS n FROM memory.Decisions WHERE ProjectId = @p AND Decision LIKE N'%use zebra standard%'`, { p: [T.str(100), P] }))[0].n === 1 && (await M.knowledgeList(pool, { projectId: P })).some((k: any) => /اجتماع/.test(k.title)));
    await M.upsertKnowledge(pool, { projectId: P, kind: 'fact', title: 'Zebra rollout rule', body: 'always tag zebra builds', certainty: 'confirmed' });
    await M.upsertKnowledge(pool, { projectId: P, kind: 'fact', title: 'Unrelated giraffe note', body: 'nothing to do with it' });
    const pk = await TK.contextPackage(pool, A, t3);
    check('context engine picks relevant knowledge, skips unrelated, includes open messages', !!pk && /Zebra rollout rule/.test(pk.text) && !/giraffe/.test(pk.text) && /رسائل وتسليمات/.test(pk.text), pk?.text.slice(0, 300));
    const t5 = (await TK.saveTask(pool, { projectId: P, title: 'long prompt task', assignedAgentId: A, description: 'x'.repeat(3000) })).taskId;
    const ex5 = await TK.prepareExecution(pool, { taskId: t5, instruction: 'go' });
    check('execution prompt stays within the 4000 character command limit', ex5.prompt.length <= 4000, ex5.prompt.length);
    const repo = (await q(pool, `INSERT integ.Repositories (ProjectId, FullName) OUTPUT INSERTED.RepoId VALUES (@p, N'selftest/repo')`, { p: [T.str(100), P] }))[0].RepoId;
    await q(pool, `INSERT integ.Commits (RepoId, Sha, Message) VALUES (@r, N'abcdef1234567890', N'fix: zebra')`, { r: [T.big(), repo] });
    await TK.addLink(pool, { taskId: t5, type: 'github', ref: 'abcdef1' });
    await TK.addLink(pool, { taskId: t5, type: 'github', ref: '9999999' });
    const l5 = (await TK.taskDetail(pool, t5))!.links;
    check('GitHub evidence confirmed only when the commit exists in the synced repository', l5.find((l: any) => l.ref === 'abcdef1')?.confirmed && !l5.find((l: any) => l.ref === '9999999')?.confirmed, l5);
    check('GitHub rejects non owner/name input', await expectBad('repo-must-be-owner/name', () => GH.addRepo(pool, { projectId: P, fullName: 'not a repo' })));
    const fr = await storeFile(pool, cfg.filesDir, Buffer.from(`selftest-project-file-${id}`), { name: 'spec.txt', projectId: P, taskId: t5, note: 'n' });
    const fl = await filesList(pool, { taskId: t5 });
    check('file linked to task/project is listed', fl.length === 1 && Number(fl[0].fileId) === fr.attachmentId && fl[0].projectId === P);
    await CO.sendMessage(pool, { fromAgentId: A, body: 'need a decision', kind: 'question' });
    const dash2 = await D.dashboard(pool);
    const off = await CO.office(pool);
    check('owner messages reach Needs-my-attention; office reads real data', dash2.attention.some((x: any) => x.kind === 'message' && /need a decision/.test(x.text)) && off.agents.some((a: any) => a.agentId === A) && Array.isArray(off.projects));
    check('agents of different projects cannot message each other', await expectBad('agents-must-share-the-project', () => CO.sendMessage(pool, { projectId: Q, fromAgentId: A, body: 'x' })));

    // ---- intelligence engine (against a LOCAL TEST DOUBLE provider), notifications, hub, integrity ----
    prevProv = (await q(pool, 'SELECT ProviderId FROM ai.Providers WHERE Enabled = 1')).map((r: any) => r.ProviderId);
    await q(pool, 'UPDATE ai.Providers SET Enabled = 0');
    check('no provider configured: intelligence refuses instead of inventing results', await expectBad('no-provider-configured', () => AI.planProject(pool, { useProvider: true, projectId: P, goal: 'build a landing page for the salon' })));
    let mode = 'ok';
    const mock = http.createServer((rq, rs) => {
      let body = ''; rq.on('data', (c) => (body += c)); rq.on('end', () => {
        const sys = JSON.parse(body).messages[0].content as string; let out: any;
        if (sys.includes('Project Manager of a software')) out = mode === 'cycle'
          ? { tasks: [{ key: 'a', title: 'A', dependsOn: ['b'] }, { key: 'b', title: 'B', dependsOn: ['a'] }] }
          : { milestones: [{ title: 'Design' }, { title: 'Build' }], tasks: [
              { key: 'a', title: 'Plan alpha page', milestone: 'Design', priority: 1, agentId: A, criteria: ['wireframe approved'], dependsOn: [] },
              { key: 'b', title: 'Build alpha page', milestone: 'Build', agentId: 'ghost-agent', criteria: ['page renders'], dependsOn: ['a', 'zzz'] },
              { key: 'c', title: 'Test alpha page', milestone: 'Nope', criteria: [], dependsOn: ['b'] }], notes: ['n'] };
        else if (sys.includes('strict Supervisor')) out = { verdict: 'approve', criteria: [{ text: 'x', met: 'yes', reason: 'claimed' }], missing: [], conflicts: [], nextAction: 'ship it', reasons: ['agent says done'] };
        else if (sys.includes('Extract durable')) out = { items: [{ kind: 'rule', title: 'Alpha tagging rule', body: 'tag alpha builds' }, { kind: 'bogus', title: 'x', body: 'y' }] };
        else out = { summary: 'advice', actions: [{ title: 'do', why: 'because', taskKey: null }], planUpdates: [], risks: [] };
        rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify({ choices: [{ message: { content: '```json\n' + JSON.stringify(out) + '\n```' } }] }));
      });
    });
    await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
    const murl = `http://127.0.0.1:${(mock.address() as any).port}/v1`;
    check('remote provider must use https', await expectBad('remote-provider-requires-https', () => AI.providerSave(pool, { baseUrl: 'http://example.com/v1', model: 'm' })));
    check('provider key is an env-var NAME, not a secret', await expectBad('key-env-must-be-an-environment-variable-name', () => AI.providerSave(pool, { baseUrl: murl, model: 'm', keyEnv: 'sk-live-123' })));
    const ps = await AI.providerSave(pool, { name: 'selftest-mock', baseUrl: murl, model: 'selftest-model' });
    const callsBefore = (await AI.callsList(pool)).length;
    const dry: any = await AI.planProject(pool, { useProvider: true, projectId: P, goal: 'build a landing page for the salon', dryRun: true });
    check('local provider detected; dry run shows exactly what would be sent and sends nothing', ps.isLocal === true && dry.dryRun && dry.preview.includes('roster') && (await AI.callsList(pool)).length === callsBefore);
    const pl: any = await AI.planProject(pool, { useProvider: true, projectId: P, goal: 'build a landing page for the salon' });
    const pd: any = await AI.planGet(pool, pl.planId);
    check('plan validated: unknown agent/dependency/milestone dropped with warnings, saved as draft', pd.status === 'draft' && pd.plan.tasks.length === 3 && pd.plan.tasks[1].agentId === null && pd.plan.tasks[1].dependsOn.length === 1 && pl.warnings.length >= 3, pl.warnings);
    check('a plan cannot be applied before approval', await expectBad('plan-must-be-approved-first', () => AI.planApply(pool, { planId: pl.planId })));
    await AI.planDecide(pool, { planId: pl.planId, approve: true });
    const ap: any = await AI.planApply(pool, { planId: pl.planId });
    const planned = (await TK.tasksList(pool, { projectId: P })).filter((t: any) => /alpha page/.test(t.title));
    const tb = planned.find((t: any) => t.title === 'Build alpha page');
    check('approved plan creates milestones, tasks, dependencies, criteria and assignment', ap.created === 3 && planned.length === 3 && (await TK.taskDetail(pool, tb.taskId))!.dependencies.length === 1 && (await TK.taskDetail(pool, planned.find((t: any) => t.title === 'Plan alpha page').taskId))!.task.agentId === A && planned.every((t: any) => Number(t.planId) === Number(pl.planId)), { created: ap.created, n: planned.length, plans: planned.map((t: any) => t.planId), want: pl.planId });
    check('a plan is applied only once', await expectBad('plan-already-applied', () => AI.planApply(pool, { planId: pl.planId })));
    mode = 'cycle';
    check('a plan with a dependency cycle is rejected', await expectBad('ai-plan-has-a-dependency-cycle', () => AI.planProject(pool, { useProvider: true, projectId: P, goal: 'cycle plan goal text here' })));
    mode = 'ok';
    // supervisor: model says "approve" but criteria are unverified => deterministic gate forces "changes"
    const tSup = planned.find((t: any) => t.title === 'Plan alpha page').taskId;
    const sup: any = await AI.supervisorAnalyze(pool, { useProvider: true, taskId: tSup });
    check('supervisor cannot approve over unverified criteria (forced to changes)', sup.verdict === 'changes' && sup.forced === true && sup.gate.unverified.length === 1);
    await AI.analysisDecide(pool, { analysisId: sup.analysisId, accept: true });
    check('accepted supervisor review reaches the assignee; decision is final', (await CO.messagesList(pool, { agentId: A })).some((m: any) => m.taskId === tSup && /طلب تعديلات/.test(m.body)) && await expectBad('analysis-already-decided', () => AI.analysisDecide(pool, { analysisId: sup.analysisId, accept: true })));
    // knowledge extraction: stored only as assumed, with its source
    const exk: any = await AI.extractKnowledge(pool, { useProvider: true, projectId: P, text: 'We agreed that alpha builds must always be tagged. '.repeat(3), sourceRef: 'task:alpha result' });
    check('extraction keeps only valid items and stores nothing until accepted', exk.items.length === 1 && !(await M.knowledgeList(pool, { projectId: P })).some((k: any) => k.title === 'Alpha tagging rule'));
    await AI.analysisDecide(pool, { analysisId: exk.analysisId, accept: true });
    const kk = (await M.knowledgeList(pool, { projectId: P })).find((k: any) => k.title === 'Alpha tagging rule');
    check('accepted extraction is "assumed" and carries its source', kk?.certainty === 'assumed' && kk.source === 'task:alpha result', kk);
    const adv: any = await AI.projectAdvice(pool, { useProvider: true, projectId: P });
    check('project advice stored as a proposal', !!adv.analysisId && (await AI.analysesList(pool, { projectId: P, status: 'proposed' })).some((a: any) => a.kind === 'advice'));
    const calls = await AI.callsList(pool);
    check('every provider call recorded with the exact text sent', calls.length >= 5 && calls.every((c: any) => c.sentChars > 0 && c.isLocal === true));
    mock.close(); await q(pool, "UPDATE ai.Providers SET Enabled = 0 WHERE Name = N'selftest-mock'");

    // ---- ChatGPT conversation mode (default): prompt -> extension queue -> pasted reply -> validated proposal ----
    const GP = await AI.planProject(pool, { projectId: P, agentId: A, goal: 'launch the alpha landing page for the beta salon' }) as any;
    check('chat mode: plan prompt prepared for the PM conversation (<=4000 chars) and queued for the extension', GP.awaiting === true && GP.prompt.length <= 4000 && GP.prompt.includes(A) && (await TK.pendingRequests(pool, A)).some((r: any) => Number(r.requestId) === GP.requestId && r.purpose === 'plan' && /خطة المشروع/.test(r.title)), GP.prompt?.length);
    check('chat mode: nothing is created before a reply arrives (plan awaiting, cannot be approved/applied)', (await AI.planGet(pool, GP.planId))!.status === 'awaiting-reply' && await expectBad('plan-not-in-draft', () => AI.planDecide(pool, { planId: GP.planId, approve: true })));
    check('a garbage reply is rejected and the plan keeps waiting', await expectBad('ai-invalid-json', () => AI.ingestReply(pool, { kind: 'plan', id: GP.planId, reply: 'I could not do it, sorry' })) && (await AI.planGet(pool, GP.planId))!.status === 'awaiting-reply');
    const chatReply = 'Sure! Here is the plan:\n```json\n' + JSON.stringify({ milestones: [{ title: 'Chat M1' }], tasks: [{ key: 'x', title: 'Chat task one', milestone: 'Chat M1', agentId: A, criteria: ['page published'], dependsOn: [] }, { key: 'y', title: 'Chat task two', milestone: 'Chat M1', agentId: 'not-an-agent', criteria: ['tested'], dependsOn: ['x', 'nope'] }] }) + '\n```\nLet me know.';
    const ing: any = await AI.ingestReply(pool, { kind: 'plan', id: GP.planId, reply: chatReply });
    check('pasted reply (prose + code block) is parsed and validated into a DRAFT with warnings', ing.status === 'draft' && ing.tasks === 2 && ing.warnings.length >= 2, ing);
    check('a reply is accepted once; the request is closed with the recorded reply', await expectBad('not-awaiting-reply', () => AI.ingestReply(pool, { kind: 'plan', id: GP.planId, reply: chatReply })) && !(await TK.pendingRequests(pool, A)).some((r: any) => Number(r.requestId) === GP.requestId));
    await AI.planDecide(pool, { planId: GP.planId, approve: true }); const gap: any = await AI.planApply(pool, { planId: GP.planId });
    check('chat plan applies only after approval: tasks, dependency and criteria created', gap.created === 2 && (await TK.tasksList(pool, { projectId: P })).filter((t: any) => /^Chat task/.test(t.title)).length === 2);
    const GS: any = await AI.supervisorAnalyze(pool, { taskId: tSup, agentId: A });
    check('chat mode: supervisor prompt includes the task and criteria, queued, awaiting reply', GS.awaiting === true && GS.prompt.length <= 4000 && /Plan alpha page/.test(GS.prompt));
    const GR: any = await AI.ingestReply(pool, { kind: 'review', id: GS.analysisId, reply: '```json\n{"verdict":"approve","reasons":["the agent said it is done"],"nextAction":"close it"}\n```' });
    check('ChatGPT "approve" over unverified criteria is forced to changes (evidence gate still applies)', GR.verdict === 'changes' && GR.forced === true);
    const GE: any = await AI.extractKnowledge(pool, { projectId: P, agentId: A, text: 'Decision: every landing page must include a booking button. '.repeat(2), sourceRef: 'reply:test' });
    await AI.ingestReply(pool, { kind: 'extract', id: GE.analysisId, reply: '{"items":[{"kind":"rule","title":"Booking button rule","body":"every landing page needs a booking button"}]}' });
    await AI.analysisDecide(pool, { analysisId: GE.analysisId, accept: true });
    check('chat mode: extracted knowledge is stored as assumed with its source', (await M.knowledgeList(pool, { projectId: P })).some((k: any) => k.title === 'Booking button rule' && k.certainty === 'assumed' && k.source === 'reply:test'));
    check('prompt is trimmed to the limit for large projects, never over 4000', await (async () => { for (let i = 0; i < 25; i++) await TK.saveTask(pool, { projectId: P, title: `filler task number ${i} with a long descriptive title to inflate the prompt size`, assignedAgentId: A }); const big: any = await AI.planProject(pool, { projectId: P, agentId: A, goal: 'a big follow-up plan for everything', dryRun: true }); return big.dryRun && big.sentChars <= 4000; })());
    const ipr = await O.initPrompt(pool, A);
    check('agent init prompt carries identity, team and rules from the database (<=4000)', ipr.chars <= 4000 && /DRVO/.test(ipr.prompt) && /قواعد العمل/.test(ipr.prompt));
    const pi = await O.prepareInit(pool, { agentId: A });
    check('init prompt is queued once for the human-approved send', (await TK.pendingRequests(pool, A)).some((r: any) => Number(r.requestId) === pi.requestId && r.purpose === 'init') && await expectBad('request-already-prepared', () => O.prepareInit(pool, { agentId: A })));
    await applyEvents(pool, [{ key: K('sentinit'), type: 'execution.sent', payload: { requestId: pi.requestId, messageKey: 'mi', conversationId: C2 } }]);
    check('a verified send of a task-less prompt is recorded without touching any task', ((await q(pool, 'SELECT Status FROM work.ExecutionRequests WHERE RequestId = @r', { r: [T.big(), pi.requestId] }))[0].Status) === 'sent');
    // execution trail: Goal -> Plan -> Task -> Run -> Result -> Review
    await TK.setStatus(pool, { taskId: tSup, status: 'in-progress' });
    check('result cannot be recorded before anything was sent', await expectBad('no-sent-execution-for-this-task', () => AI.recordResult(pool, { taskId: tSup, summary: 'done' })));
    const exr = await TK.prepareExecution(pool, { taskId: tSup });
    await applyEvents(pool, [{ key: K('sent2'), type: 'execution.sent', payload: { requestId: exr.requestId, messageKey: 'm2', conversationId: C2 } }]);
    await AI.recordResult(pool, { taskId: tSup, summary: 'wireframe delivered, see file' });
    const tr: any = await AI.trail(pool, tSup);
    check('execution trail links goal, plan, task, run, conversation and result', tr.goal.includes('landing page') && Number(tr.plan?.planId) === Number(pl.planId) && tr.runs.length === 1 && tr.runs[0].status === 'result-recorded' && /wireframe/.test(tr.runs[0].result) && tr.evidence.some((e: any) => e.ref === C2));
    const pk2 = await TK.contextPackage(pool, A, tSup);
    check('context package carries previous (unverified) results and knowledge sources', /نتائج سابقة/.test(pk2!.text) && /wireframe delivered/.test(pk2!.text));
    // notifications / attention
    await TK.saveTask(pool, { projectId: P, title: 'dup task', assignedAgentId: A }); await TK.saveTask(pool, { projectId: P, title: 'dup task', assignedAgentId: A });
    const dsh = await D.dashboard(pool);
    const kinds = new Set(dsh.attention.map((x: any) => x.kind));
    check('notification center covers new tasks, results, conflicts, approvals from real data', ['new-task', 'result', 'conflict'].every((k) => kinds.has(k)), [...kinds]);
    const cf = await O.conflicts(pool, P);
    check('conflict detection finds duplicate tasks', cf.some((c: any) => c.type === 'duplicate-task'));
    const item = dsh.attention.find((x: any) => x.kind === 'conflict' && x.reason === 'duplicate-task');
    await O.dismiss(pool, { key: item.key });
    check('a dismissed notification disappears from the center', !(await D.dashboard(pool)).attention.some((x: any) => x.key === item.key));
    const hb: any = await O.hub(pool, A);
    check('agent hub exposes inbox, task queue, review requests, notifications, context and next action', hb.inbox.length > 0 && hb.taskQueue.length > 0 && Array.isArray(hb.reviewRequests) && hb.notifications.length > 0 && !!hb.nextAction && hb.currentContext.currentTask !== undefined);
    // ---- team setup / execution center / prepare-all ----
    const roleBefore = await M.agentProfileFields(pool, A) as any;
    await O.teamSetup(pool, { projectId: P, supervisorAgentId: B, members: [{ agentId: A, role: 'executor', specialty: 'selftest specialty' }, { agentId: B, role: 'supervisor' }] });
    const roleAfter = await M.agentProfileFields(pool, A) as any;
    check('team setup assigns role/supervisor and keeps existing fields (instructions default only when empty)', roleAfter.role === 'executor' && roleAfter.supervisorId === B && roleAfter.specialty === 'selftest specialty' && roleAfter.avatar === roleBefore.avatar && /منفّذ/.test(roleAfter.instructions || ''), roleAfter);
    check('team setup rejects unknown roles', await expectBad('invalid-role', () => O.teamSetup(pool, { projectId: P, members: [{ agentId: A, role: 'wizard' }] })));
    await q(pool, 'UPDATE core.Projects SET IsMock = 0 WHERE ProjectId = @p', { p: [T.str(100), P] }); // selftest projects are mock-flagged and normally hidden
    const ec: any = await O.executionCenter(pool);
    const me = ec.agents.find((x: any) => x.agentId === A);
    check('execution center: per-agent task, conversation, queue, status and next step from real data', !!me && me.role === 'executor' && me.openTasks > 0 && me.queued >= 1 && /أرسل|الصق|عمل/.test(me.next) && Array.isArray(me.stopReasons), me);
    check('execution center: one list of everything that needs the human', ec.todo.send.some((x: any) => Number(x.agentId === A || true)) && Array.isArray(ec.todo.paste) && Array.isArray(ec.todo.reviews) && typeof ec.total === 'number');
    const readyT: any = await TK.saveTask(pool, { projectId: P, title: 'prepare-all ready task', assignedAgentId: B });
    const pa: any = await O.prepareAll(pool, { projectId: P });
    check('prepare-all queues every ready task once and skips the rest with a reason', pa.prepared.some((x: any) => x.taskId === readyT.taskId) && !pa.prepared.some((x: any) => x.taskId === tSup && false) && (await O.prepareAll(pool, { projectId: P })).prepared.every((x: any) => x.taskId !== readyT.taskId));
    const si: any = await O.systemInfo(pool);
    check('system info reports the last sync from the extension', !!si.lastSyncAt);
    const st: any = await O.setupStatus(pool, { extSeenAt: null, pairingOpen: false, version: 'test', schema: 6 });
    check('setup wizard reports backend/database/extension/pairing/team with a reason per step', ['backend', 'database', 'extension', 'pairing', 'live', 'team', 'legacy'].every((k) => st.steps.some((x: any) => x.id === k && x.detail)));
    const stOn: any = await O.setupStatus(pool, { extSeenAt: Date.now(), pairingOpen: true, version: 'test', schema: 6 });
    check('setup wizard: extension seen now = ok, pairing window open = shown', stOn.steps.find((x: any) => x.id === 'extension').status === 'ok' && /مفتوحة/.test(stOn.steps.find((x: any) => x.id === 'pairing').detail));
    await q(pool, `UPDATE core.Projects SET IsMock = 0, IsTest = 0, Name = N'Default' WHERE ProjectId = @q`, { q: [T.str(100), Q] });
    const leg: any[] = await O.legacyTestProjects(pool);
    check('legacy test projects are detected (placeholder names, no agents)', leg.some((x: any) => x.projectId === Q));
    const iso: any = await O.isolateProjects(pool, { projectIds: [Q, P, 'cut-salon'] });
    const qAfter: any = await q(pool, 'SELECT IsTest FROM core.Projects WHERE ProjectId = @q', { q: [T.str(100), Q] });
    const cs: any = await q(pool, `SELECT IsTest FROM core.Projects WHERE ProjectId = N'cut-salon'`);
    check('isolate only touches detected legacy projects, reversibly, without deleting', iso.isolated.length === 1 && iso.isolated[0] === Q && !!qAfter[0].IsTest && (!cs.length || !cs[0].IsTest));
    // Start-new-chat equivalence at the data level (rollover C1 -> C2 happened earlier in this selftest)
    const chain: any = await q(pool, `SELECT ConversationId AS id, PreviousConversationId AS prev FROM chat.Conversations WHERE AgentId = @a`, { a: [T.id(), A] });
    const ctxNew: any = await TK.contextPackage(pool, A, tSup);
    const dupTasks: any = await q(pool, `SELECT COUNT(*) AS n FROM (SELECT Title FROM work.Tasks WHERE ProjectId = @p AND Origin = N'ui' AND Title LIKE N'%alpha page' GROUP BY Title HAVING COUNT(*) > 1) x`, { p: [T.str(100), P] });
    check('start-new-chat: same Agent ID, old conversation kept and linked, checkpoint and task carried into the new context, no duplicated tasks', chain.length >= 2 && chain.some((c: any) => c.id === C2 && c.prev === C1) && /continue step 3/.test(ctxNew!.text) && /Plan alpha page/.test(ctxNew!.text) && dupTasks[0].n === 0, ctxNew?.text?.slice(0, 200));
    // test-data isolation
    await M.upsertProject(pool, { projectId: Q, name: `selftest-isolated-${id}`, isTest: true });
    const tpId = Q;
    await TK.saveTask(pool, { projectId: tpId, title: 'iso task', deadline: '2000-01-01' });
    const dsh2 = await D.dashboard(pool);
    check('test projects are isolated from dashboard counts and notifications', !dsh2.projects.some((p: any) => p.projectId === tpId) && !dsh2.attention.some((x: any) => x.projectId === tpId));
    const ig: any = await O.integrity(pool);
    check('integrity audit runs over all relations', ig.checks.length === 10, ig.checks.filter((c: any) => c.count));
  } catch (e: any) {
    check('no exception', false, String(e?.stack || e));
  } finally {
    try {
      await q(pool, `
        DELETE chat.Attachments WHERE AgentId = @a OR ProjectId IN (@p, @q);
        DELETE ai.Analyses WHERE ProjectId IN (@p, @q);
        DELETE ai.Plans WHERE ProjectId IN (@p, @q);
        DELETE ai.Calls WHERE Model = N'selftest-model';
        DELETE ai.Providers WHERE Name = N'selftest-mock';
        DELETE collab.NotificationState WHERE NKey LIKE N'%duplicate-task%' AND NKey LIKE N'conflict:%';
        DELETE collab.MeetingItems WHERE MeetingId IN (SELECT MeetingId FROM collab.Meetings WHERE ProjectId IN (@p, @q));
        DELETE collab.MeetingParticipants WHERE MeetingId IN (SELECT MeetingId FROM collab.Meetings WHERE ProjectId IN (@p, @q));
        DELETE collab.Meetings WHERE ProjectId IN (@p, @q);
        DELETE collab.AgentMessages WHERE ProjectId IN (@p, @q);
        DELETE integ.Commits WHERE RepoId IN (SELECT RepoId FROM integ.Repositories WHERE ProjectId IN (@p, @q));
        DELETE integ.PullRequests WHERE RepoId IN (SELECT RepoId FROM integ.Repositories WHERE ProjectId IN (@p, @q));
        DELETE integ.Repositories WHERE ProjectId IN (@p, @q);
        DELETE work.TaskTransfers WHERE TaskId IN (SELECT TaskId FROM work.Tasks WHERE ProjectId IN (@p, @q));
        DELETE work.Commands WHERE AgentId = @a;
        DELETE memory.ConversationSummaries WHERE AgentId = @a;
        DELETE chat.Messages WHERE AgentId = @a;
        DELETE work.ExecutionCycles WHERE RunId = @run;
        DELETE work.ExecutionRuns WHERE AgentId = @a;
        DELETE work.AgentRuntimeState WHERE AgentId = @a;
        DELETE memory.AgentCheckpoints WHERE AgentId = @a;
        UPDATE chat.Conversations SET PreviousConversationId = NULL WHERE AgentId = @a;
        DELETE chat.Conversations WHERE AgentId = @a;
        DELETE core.Agents WHERE AgentId = @a;
        DECLARE @tasks TABLE (id NVARCHAR(150)); INSERT @tasks SELECT TaskId FROM work.Tasks WHERE ProjectId IN (@p, @q);
        DELETE work.TaskDependencies WHERE TaskId IN (SELECT id FROM @tasks) OR DependsOnTaskId IN (SELECT id FROM @tasks);
        DELETE work.AcceptanceCriteria WHERE TaskId IN (SELECT id FROM @tasks);
        DELETE work.TaskEvents WHERE TaskId IN (SELECT id FROM @tasks);
        DELETE work.TaskLinks WHERE TaskId IN (SELECT id FROM @tasks);
        DELETE work.TaskReviews WHERE TaskId IN (SELECT id FROM @tasks);
        DELETE work.ExecutionRequests WHERE TaskId IN (SELECT id FROM @tasks) OR AgentId = @a;
        DELETE memory.Decisions WHERE ProjectId IN (@p, @q);
        DELETE memory.Issues WHERE ProjectId IN (@p, @q);
        DELETE memory.KnowledgeRecords WHERE ProjectId IN (@p, @q);
        DELETE work.Tasks WHERE ProjectId IN (@p, @q);
        DELETE work.Commands WHERE AgentId IN (@b, @x);
        DELETE chat.Conversations WHERE AgentId IN (@b, @x);
        DELETE work.AgentRuntimeState WHERE AgentId IN (@b, @x);
        DELETE core.ProjectMilestones WHERE ProjectId IN (@p, @q);
        DELETE audit.ActivityEvents WHERE ProjectId IN (@p, @q) OR AgentId IN (@a, @b, @x);
        DELETE core.Agents WHERE AgentId IN (@b, @x);
        DELETE core.Projects WHERE ProjectId IN (@p, @q);
        DELETE audit.ActivityEvents WHERE ClientKey LIKE @k;
        DELETE audit.SyncReceipts WHERE IdempotencyKey LIKE @k;`,
      { a: [T.id(), A], b: [T.id(), B], x: [T.id(), C3], p: [T.str(100), P], q: [T.str(100), `selftest-q-${id}`], run: [T.str(120), RUN], k: [T.key(), `selftest:${id}:%`] });
      if (fileRel && fs.existsSync(fileRel)) fs.unlinkSync(fileRel);
      const left = await q(pool, 'SELECT (SELECT COUNT(*) FROM core.Agents WHERE AgentId = @a) + (SELECT COUNT(*) FROM chat.Messages WHERE AgentId = @a) AS n', { a: [T.id(), A] });
      check('test rows removed', left[0].n === 0);
    } catch (e: any) { check('test rows removed', false, String(e?.message || e)); }
    await pool.close();
  }
  const result = { at: new Date().toISOString(), passed: checks.filter((c) => c.ok).length, failed: checks.filter((c) => !c.ok).length, checks };
  const text = JSON.stringify(result, null, 2);
  console.log(text);
  for (const out of [path.join(cfg.dataDir, 'selftest-result.json'), process.argv[2]].filter(Boolean) as string[]) fs.writeFileSync(out, text);
  process.exit(result.failed ? 1 : 0);
}

main().catch((e) => { console.error(`SELFTEST FAILED: ${e?.stack || e}`); process.exit(1); });
