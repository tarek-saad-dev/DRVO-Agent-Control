// DRVO local backend: HTTP on 127.0.0.1 only. The DRVO extension is the only writer (checked by the
// browser-set Origin header); reads are also open to local tools without an Origin. No other web page
// can read or write (CORS allows only the extension's origin). Runs on Node's built-in http module.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, Config } from './config';
import { releaseReceiver } from './release-receiver';
import { workspaceFile } from './runtime-files';
import { spawn } from 'node:child_process';
import { localUpdateCenter } from './update-center';
import { createOpenCodeJobs } from './opencode';
import { createKiloJobs } from './kilo';
import { createClaudeJobs } from './claude';
import { connect, Pool } from './db';
import { applyEvents, SyncEvent } from './sync';
import { health, listAgents, agentMessages, agentContext } from './queries';
import { storeFile, fileInfo, filesList, MAX_FILE_BYTES } from './files';
import * as C from './collab';
import * as G from './github';
import { migrate } from './migrate';
import { loadTokens, roleOf, allowed, Pairing, hostOk } from './auth';
import * as AI from './ai';
import * as O from './ops';
import { overview, search, agentProfile, conversationsList, conversationMessages, exportData, storageInfo } from './memory';
import * as M from './manage';
import * as K from './tasks';
import * as D from './dashboard';
import { importChatgptConversation, addManualMessage, addManualSummary } from './importer';

const VERSION: string = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
const MAX_JSON_BYTES = 20 * 1024 * 1024;

function logger(cfg: Config) {
  const file = path.join(cfg.logsDir, 'backend.log');
  return (msg: string) => {
    const line = `${new Date().toISOString()} ${msg}\n`;
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line);
    } catch { /* logging never breaks requests */ }
    process.stdout.write(line);
  };
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('payload-too-large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function start() {
  const cfg = loadConfig();
  const log = logger(cfg);
  const ext = `chrome-extension://${cfg.extensionId}`;
  const self = `http://127.0.0.1:${cfg.port}`;
  const managedSchema = process.env.DRVO_MANAGED_SCHEMA;
  const m = managedSchema === undefined ? await migrate(cfg, (s) => log(s)) : { version: Number(managedSchema) };
  const pool: Pool = await connect(cfg, cfg.database);
  if (managedSchema !== undefined) {
    try {
      const current = await health(pool);
      if (current.schemaVersion !== m.version) throw new Error('Managed runtime requires the existing compatible database schema.');
    } catch (error) {
      await pool.close();
      throw error;
    }
  }
  const uiFile = () => workspaceFile(cfg.dataDir, path.join(__dirname, '..', 'ui', 'index.html'));
  const tokens = loadTokens(cfg.dataDir);
  const receiveRelease = releaseReceiver(cfg.dataDir);
  let restartScheduled = false;
  const scheduleBackendRestart = () => {
    if (restartScheduled) return;
    restartScheduled = true;
    const root = process.env.DRVO_SOURCE_ROOT || path.resolve(__dirname, '..', '..');
    const startScript = path.join(root, 'backend', 'scripts', 'start.ps1');
    const helper = `$deadline=(Get-Date).AddSeconds(15); while((Get-Date) -lt $deadline){ try { Get-Process -Id ${process.pid} -ErrorAction Stop | Out-Null } catch { break }; Start-Sleep -Milliseconds 200 }; & '${startScript.replace(/'/g, "''")}'`;
    try {
      spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', helper],
        { detached: true, stdio: 'ignore', windowsHide: true, env: process.env }).unref();
    } catch { /* Keep serving if the host cannot launch the startup script. */ }
    setTimeout(() => void shutdown(), 2500);
  };
  const updates = localUpdateCenter(cfg.dataDir, cfg.port, { onBackendActivated: scheduleBackendRestart });
  const opencodeJobs = createOpenCodeJobs({ dataDir: cfg.dataDir });
  const kiloJobs = createKiloJobs({ dataDir: cfg.dataDir });
  const claudeJobs = createClaudeJobs({ dataDir: cfg.dataDir });
  const cliJobs: Record<string, ReturnType<typeof createOpenCodeJobs>> = { opencode: opencodeJobs, kilo: kiloJobs, claude: claudeJobs };
  const pairing = new Pairing();
  let extSeenAt: number | null = null;
  log(`DRVO backend ${VERSION} connected to ${cfg.server}/${cfg.database} (schema ${m.version}).`);

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin as string | undefined;
    const send = (status: number, body: any, headers: Record<string, string> = {}) => {
      const data = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(data.length), ...cors, ...headers });
      res.end(data);
    };
    const cors: Record<string, string> = origin === ext ? {
      'Access-Control-Allow-Origin': ext, Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-DRVO-Token, X-DRVO-File-Name, X-DRVO-Agent, X-DRVO-Project, X-DRVO-Task, X-DRVO-Note',
      'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '600',
    } : {};
    try {
      if (origin && origin !== ext && origin !== self) return send(403, { error: 'origin-not-allowed' });
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const url = new URL(req.url || '/', self);
      const parts = url.pathname.split('/').filter(Boolean);
      const isWrite = req.method === 'POST';
      // --- security: DNS-rebinding guard, token roles, pairing ---
      if (!hostOk(req.headers.host, cfg.port)) return send(403, { error: 'host-not-allowed' });
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
        const fetchSite = req.headers['sec-fetch-site'] as string | undefined;
        // A top-level navigation exposes nothing to the linking site (same-origin policy + frame-ancestors none); subresource/script/fetch loads from other sites are refused.
        if (fetchSite && !['same-origin', 'none'].includes(fetchSite) && (req.headers['sec-fetch-mode'] !== 'navigate' || req.headers['sec-fetch-dest'] !== 'document')) return send(403, { error: 'cross-site-not-allowed' });
        const page = Buffer.from(fs.readFileSync(uiFile(), 'utf8').replace('__DRVO_TOKEN__', tokens.ui));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(page.length), 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
        return res.end(page);
      }
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ...(await health(pool)), version: VERSION, taskOperations: 1, workspaceUpdates: true, runtimeCommit: process.env.DRVO_RUNTIME_COMMIT ?? null });
      if (isWrite && url.pathname === '/pair') {
        if (origin !== ext) return send(403, { error: 'pairing-only-from-extension' });
        if (!pairing.isOpen()) return send(403, { error: 'pairing-closed' });
        pairing.close(); log('extension paired');
        return send(200, { token: tokens.ext });
      }
      const role = roleOf(tokens, req.headers['x-drvo-token'] as string | undefined);
      if (!role) return send(401, { error: 'unauthorized' });
      if (!allowed(role, req.method || 'GET', url.pathname)) return send(403, { error: 'forbidden-for-role' });
      if (role === 'ext' ? origin !== ext : (origin !== undefined && origin !== self)) return send(403, { error: 'token-origin-mismatch' });
      if (role === 'ext') extSeenAt = Date.now();
      // Writes: the extension, plus the local Memory Center page (same origin) for import and manual entries only.
      const uiWrite = origin === self && (url.pathname.startsWith('/import/') || url.pathname.startsWith('/manual/') || url.pathname.startsWith('/manage/'));
      if (isWrite && origin !== ext && !uiWrite) return send(403, { error: 'writes-only-from-extension' });

      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ...(await health(pool)), version: VERSION });
      if (isWrite && url.pathname === '/sync') {
        const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
        const events: SyncEvent[] = Array.isArray(body.events) ? body.events.slice(0, 200) : [];
        const results = await applyEvents(pool, events);
        const failed = results.find((r) => r.status === 'failed');
        if (failed) log(`sync: event ${failed.key} failed: ${failed.error}`);
        return send(200, { results });
      }
      const sp = url.searchParams;
      // Native CLI jobs (OpenCode, Kilo, Claude): fixed local executable, validated prompt/model, durable receipts.
      // Only the paired extension role may call these routes (checked above and in auth.ts).
      const cliProvider = role === 'ext' && (parts[0] === 'opencode' || parts[0] === 'kilo' || parts[0] === 'claude') ? parts[0] : null;
      const cli = cliProvider ? cliJobs[cliProvider] : null;
      if (cli && cliProvider && parts[1] === 'pick-directory' && parts.length === 2) {
        if (!isWrite) return send(405, { error: 'method-not-allowed' });
        let body: any = {};
        try {
          const raw = await readBody(req, 32 * 1024);
          if (raw.length) body = JSON.parse(raw.toString('utf8'));
        } catch { return send(400, { error: `invalid-${cliProvider}-directory-request` }); }
        try { return send(200, await cli.pickDirectory(body?.start), { 'Cache-Control': 'no-store' }); }
        catch (error: any) { return send(error?.status || 500, { error: error?.message || `${cliProvider}-directory-failed` }); }
      }
      if (cli && cliProvider && parts[1] === 'worktrees' && parts[2] === 'cleanup' && parts.length === 3) {
        if (!isWrite) return send(405, { error: 'method-not-allowed' });
        let body: any = {};
        try {
          const raw = await readBody(req, 32 * 1024);
          if (raw.length) body = JSON.parse(raw.toString('utf8'));
        } catch { return send(400, { error: `invalid-${cliProvider}-cleanup-request` }); }
        const keep = Array.isArray(body?.keep) ? body.keep.filter((x: unknown) => typeof x === 'string') : [];
        return send(200, cli.cleanupWorktrees(keep), { 'Cache-Control': 'no-store' });
      }
      if (cli && cliProvider && parts[1] === 'jobs') {
        if (isWrite && parts.length === 2) {
          let body: any;
          try { body = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8') || '{}'); }
          catch { return send(400, { error: `invalid-${cliProvider}-job` }); }
          return send(200, cli.start(body), { 'Cache-Control': 'no-store' });
        }
        if (req.method === 'GET' && parts.length === 3) {
          const id = decodeURIComponent(parts[2]);
          const wait = Number(sp.get('wait') || 0);
          if (!Number.isFinite(wait) || wait <= 0) {
            const job = cli.get(id);
            return job ? send(200, job, { 'Cache-Control': 'no-store' }) : send(404, { error: `${cliProvider}-job-not-found` });
          }
          const controller = new AbortController();
          const onClose = () => controller.abort();
          res.on('close', onClose);
          try {
            const job = await cli.wait(id, Math.min(Math.max(wait, 1), 30_000), controller.signal);
            if (req.destroyed || res.destroyed) return;
            return job ? send(200, job, { 'Cache-Control': 'no-store' }) : send(404, { error: `${cliProvider}-job-not-found` });
          } finally { res.off('close', onClose); }
        }
        if (isWrite && parts.length === 4 && parts[3] === 'cancel') {
          const job = cli.cancel(decodeURIComponent(parts[2]));
          return job ? send(200, job, { 'Cache-Control': 'no-store' }) : send(404, { error: `${cliProvider}-job-not-found` });
        }
      }
      if (req.method === 'GET') {
        if (url.pathname === '/system') return send(200, { backendVersion: VERSION, schemaVersion: m.version, pairingOpen: pairing.isOpen(), provider: await AI.providerGet(pool), ...(await O.systemInfo(pool)) });
        if (parts[0] === 'agents' && parts[2] === 'init-prompt' && parts.length === 3) return send(200, await O.initPrompt(pool, decodeURIComponent(parts[1])));
        if (url.pathname === '/setup') return send(200, await O.setupStatus(pool, { extSeenAt, pairingOpen: pairing.isOpen(), version: VERSION, schema: m.version }));
        if (url.pathname === '/execution') return send(200, await O.executionCenter(pool));
        if (url.pathname === '/ai/calls') return send(200, { calls: await AI.callsList(pool) });
        if (url.pathname === '/ai/plans') return send(200, { plans: await AI.plansList(pool, sp.get('project')) });
        if (parts[0] === 'ai' && parts[1] === 'plans' && parts[2]) { const r = await AI.planGet(pool, Number(parts[2])); return r ? send(200, r) : send(404, { error: 'plan-not-found' }); }
        if (url.pathname === '/ai/analyses') return send(200, { analyses: await AI.analysesList(pool, { projectId: sp.get('project'), taskId: sp.get('task'), status: sp.get('status') }) });
        if (url.pathname === '/conflicts') return send(200, { conflicts: await O.conflicts(pool, sp.get('project')) });
        if (url.pathname === '/integrity') return send(200, await O.integrity(pool));
        if (url.pathname === '/notifications') return send(200, { notifications: (await D.dashboard(pool)).attention });
        if (parts[0] === 'agents' && parts[1] && parts[2] === 'hub') { const r = await O.hub(pool, parts[1]); return r ? send(200, r) : send(404, { error: 'agent-not-found' }); }
        if (parts[0] === 'tasks' && parts[1] && parts[2] === 'trail') { const r = await AI.trail(pool, parts[1]); return r ? send(200, r) : send(404, { error: 'task-not-found' }); }
        if (url.pathname === '/projects') return send(200, { projects: await M.projectsList(pool) });
        if (parts[0] === 'projects' && parts[1] && !parts[2]) { const r = await M.projectDetail(pool, decodeURIComponent(parts[1])); return r ? send(200, r) : send(404, { error: 'project-not-found' }); }
        if (parts[0] === 'projects' && parts[1] && parts[2] === 'report') return send(200, await D.projectReport(pool, decodeURIComponent(parts[1])));
        if (url.pathname === '/team') return send(200, { agents: await M.agentsList(pool) });
        if (parts[0] === 'agents' && parts[1] && parts[2] === 'fields') { const r = await M.agentProfileFields(pool, parts[1]); return r ? send(200, r) : send(404, { error: 'agent-not-found' }); }
        if (parts[0] === 'agents' && parts[1] && parts[2] === 'report') return send(200, await D.agentReport(pool, parts[1]));
        if (parts[0] === 'agents' && parts[1] && parts[2] === 'queue') return send(200, { requests: await K.pendingRequests(pool, parts[1]) });
        if (parts[0] === 'agents' && parts[1] && parts[2] === 'package') { const r = await K.contextPackage(pool, parts[1], sp.get('task')); return r ? send(200, r) : send(404, { error: 'agent-not-found' }); }
        if (url.pathname === '/tasks') return send(200, { tasks: await K.tasksList(pool, { projectId: sp.get('project'), agentId: sp.get('agent'), status: sp.get('status'), text: sp.get('q') }) });
        if (parts[0] === 'tasks' && parts[1]) { const r = await K.taskDetail(pool, decodeURIComponent(parts[1])); return r ? send(200, r) : send(404, { error: 'task-not-found' }); }
        if (url.pathname === '/knowledge') return send(200, { records: await M.knowledgeList(pool, { projectId: sp.get('project'), agentId: sp.get('agent'), text: sp.get('q') || '' }) });
        if (url.pathname === '/dashboard') return send(200, await D.dashboard(pool));
        if (url.pathname === '/reports/company') return send(200, await D.companyReport(pool, Number(sp.get('days') || 7)));
        if (url.pathname === '/messages') return send(200, { messages: await C.messagesList(pool, { projectId: sp.get('project'), agentId: sp.get('agent'), status: sp.get('status'), owner: sp.get('owner') === '1' }) });
        if (url.pathname === '/meetings') return send(200, { meetings: await C.meetingsList(pool, sp.get('project')) });
        if (parts[0] === 'meetings' && parts[1]) { const r = await C.meetingDetail(pool, Number(parts[1])); return r ? send(200, r) : send(404, { error: 'meeting-not-found' }); }
        if (url.pathname === '/office') return send(200, await C.office(pool));
        if (url.pathname === '/evidence/github/commit') return send(200, await G.verifyCommitEvidence(pool, sp.get('project') || '', sp.get('repo') || '', sp.get('sha') || ''), { 'Cache-Control': 'no-store' });
        if (url.pathname === '/repos') return send(200, { repos: await G.reposList(pool, sp.get('project')), commits: await G.commitsList(pool, sp.get('project')) });
        if (url.pathname === '/files') return send(200, { files: await filesList(pool, { projectId: sp.get('project'), taskId: sp.get('task'), agentId: sp.get('agent') }) });
        if (url.pathname === '/meta') return send(200, { roles: M.AGENT_ROLES, statuses: K.TASK_STATUSES });
      }
      // Only the paired extension can request this fixed, local signed-extension operation.
      if (role === 'ext' && url.pathname === '/updates/extension/job') {
        if (req.method === 'GET') return send(200, updates.extensionJobStatus(), { 'Cache-Control': 'no-store' });
        if (isWrite) {
          const body = JSON.parse((await readBody(req, 512)).toString('utf8'));
          return send(202, updates.startExtensionJob(body), { 'Cache-Control': 'no-store' });
        }
      }
      // The notice route remains read-only.
      if (role === 'ext' && req.method === 'GET' && url.pathname === '/updates/extension') {
        return send(200, await updates.extensionNotice(url.searchParams.get('refresh') === '1'), { 'Cache-Control': 'no-store' });
      }
      if (role === 'ui' && req.method === 'GET' && url.pathname === '/updates') {
        return send(200, await updates.check(url.searchParams.get('refresh') === '1'));
      }
      if (isWrite && ['/manage/update/apply', '/manage/update/automatic'].includes(url.pathname)) {
        if (role !== 'ui' || origin !== self) return send(403, { error: 'local-workspace-only' });
        const body = JSON.parse((await readBody(req, 1024)).toString('utf8'));
        return send(200, url.pathname.endsWith('/automatic')
          ? await updates.setAutomatic(body?.components) : await updates.apply(body || {}));
      }
      if (isWrite && url.pathname === '/manage/release/receive') {
        if (role !== 'ui' || origin !== self) return send(403, { error: 'local-workspace-only' });
        const body = JSON.parse((await readBody(req, 1024)).toString('utf8'));
        return send(200, await receiveRelease(body?.version));
      }
      if (isWrite && parts[0] === 'manage' && url.pathname !== '/manage/file') {
        const b = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
        const ROUTES: Record<string, (b: any) => Promise<any>> = {
          'project': (x) => M.upsertProject(pool, x), 'milestone': (x) => M.upsertMilestone(pool, x), 'agent': (x) => M.setAgentProfile(pool, x),
          'agent/move': (x) => M.moveAgent(pool, x), 'agent/archive': (x) => M.archiveAgent(pool, x), 'decision': (x) => M.addDecision(pool, x), 'issue': (x) => M.upsertIssue(pool, x), 'knowledge': (x) => M.upsertKnowledge(pool, x),
          'task': (x) => K.saveTask(pool, x), 'task/assign': (x) => K.assignTask(pool, x), 'project/isolate': (x) => O.isolateProjects(pool, x), 'task/status': (x) => K.setStatus(pool, x), 'task/criterion': (x) => K.addCriterion(pool, x), 'task/criterion/verify': (x) => K.verifyCriterion(pool, x),
          'task/dependency': (x) => K.setDependency(pool, x), 'task/link': (x) => K.addLink(pool, x), 'task/review': (x) => K.reviewTask(pool, x), 'task/execute': (x) => K.prepareExecution(pool, x), 'execution/cancel': (x) => K.cancelRequest(pool, x),
          'record/remove': (x) => M.removeRecord(pool, x),
          'pair/open': async () => ({ until: pairing.open() }),
          'ai/provider': (x) => AI.providerSave(pool, x), 'ai/plan': (x) => AI.planProject(pool, x), 'ai/plan/decide': (x) => AI.planDecide(pool, x), 'ai/plan/apply': (x) => AI.planApply(pool, x),
          'ai/review': (x) => AI.supervisorAnalyze(pool, x), 'ai/advice': (x) => AI.projectAdvice(pool, x), 'ai/extract': (x) => AI.extractKnowledge(pool, x), 'ai/analysis/decide': (x) => AI.analysisDecide(pool, x), 'ai/ingest': (x) => AI.ingestReply(pool, x), 'agent/init': (x) => O.prepareInit(pool, x), 'team/setup': (x) => O.teamSetup(pool, x), 'execution/prepare-all': (x) => O.prepareAll(pool, x),
          'execution/result': (x) => AI.recordResult(pool, x), 'notification/dismiss': (x) => O.dismiss(pool, x), 'task/transfer': (x) => C.transferTask(pool, x), 'message': (x) => C.sendMessage(pool, x), 'message/resolve': (x) => C.resolveMessage(pool, x),
          'meeting': (x) => C.saveMeeting(pool, x), 'meeting/item': (x) => C.addMeetingItem(pool, x), 'meeting/close': (x) => C.closeMeeting(pool, x),
          'repo': (x) => G.addRepo(pool, x), 'repo/sync': (x) => G.syncRepo(pool, x), 'repo/remove': (x) => G.removeRepo(pool, x),
        };
        const fn = ROUTES[parts.slice(1).join('/')];
        if (!fn) return send(404, { error: 'not-found' });
        return send(200, await fn(b));
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
        const page = fs.readFileSync(uiFile());
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(page.length), 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" });
        return res.end(page);
      }
      if (req.method === 'GET' && url.pathname === '/overview') return send(200, { ...(await overview(pool)), storage: await storageInfo(pool) });
      if (req.method === 'GET' && url.pathname === '/conversations') return send(200, { conversations: await conversationsList(pool, { agentId: url.searchParams.get('agent'), projectId: url.searchParams.get('project'), limit: Number(url.searchParams.get('limit') || 50), offset: Number(url.searchParams.get('offset') || 0) }) });
      if (req.method === 'GET' && parts[0] === 'conversations' && parts[1] && parts[2] === 'messages') {
        const r = await conversationMessages(pool, decodeURIComponent(parts[1]), { afterSeq: Number(url.searchParams.get('after') || 0), limit: Number(url.searchParams.get('limit') || 100) });
        return r ? send(200, r) : send(404, { error: 'conversation-not-found' });
      }
      if (req.method === 'GET' && url.pathname === '/export') {
        const data = Buffer.from(JSON.stringify(await exportData(pool, { agentId: url.searchParams.get('agent'), conversationId: url.searchParams.get('conversation') }), null, 1));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="drvo-export.json"', 'Content-Length': String(data.length) });
        return res.end(data);
      }
      if (isWrite && url.pathname === '/import/chatgpt') {
        const b = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
        if (!b.agentId || !b.conversation) return send(400, { error: 'agentId-and-conversation-required' });
        return send(200, await importChatgptConversation(pool, String(b.agentId), b.conversation));
      }
      if (isWrite && url.pathname === '/manual/message') {
        const b = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
        if (!b.agentId || !b.conversationId || !String(b.content || '').trim()) return send(400, { error: 'agentId-conversationId-content-required' });
        return send(200, await addManualMessage(pool, b));
      }
      if (isWrite && url.pathname === '/manual/summary') {
        const b = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
        if (!b.agentId || !b.conversationId || !String(b.summary || '').trim()) return send(400, { error: 'agentId-conversationId-summary-required' });
        return send(200, await addManualSummary(pool, b));
      }
      if (req.method === 'GET' && url.pathname === '/search') return send(200, await search(pool, url.searchParams.get('q') || '', { agentId: url.searchParams.get('agent'), limit: Number(url.searchParams.get('limit') || 40), projectId: url.searchParams.get('project'), from: url.searchParams.get('from'), to: url.searchParams.get('to'), role: url.searchParams.get('role') }));
      if (req.method === 'GET' && parts[0] === 'agents' && parts[1] && parts[2] === 'profile') {
        const pr = await agentProfile(pool, parts[1]);
        return pr ? send(200, pr) : send(404, { error: 'agent-not-found' });
      }
      if (req.method === 'GET' && url.pathname === '/agents') return send(200, { agents: await listAgents(pool) });
      if (req.method === 'GET' && parts[0] === 'agents' && parts[1] && parts[2] === 'messages') {
        const before = url.searchParams.get('before');
        return send(200, { messages: await agentMessages(pool, parts[1], { limit: Number(url.searchParams.get('limit') || 50), before: before ? Number(before) : null, conversationId: url.searchParams.get('conversationId') }) });
      }
      if (req.method === 'GET' && parts[0] === 'agents' && parts[1] && parts[2] === 'context') {
        const ctx = await agentContext(pool, parts[1], Number(url.searchParams.get('replies') || 5));
        return ctx ? send(200, ctx) : send(404, { error: 'agent-not-found' });
      }
      if (isWrite && (url.pathname === '/files' || url.pathname === '/manage/file')) {
        const body = await readBody(req, MAX_FILE_BYTES);
        const name = decodeURIComponent(String(req.headers['x-drvo-file-name'] || 'file'));
        const r = await storeFile(pool, cfg.filesDir, body, { name, mime: String(req.headers['content-type'] || '') || null, agentId: (req.headers['x-drvo-agent'] as string) || null, projectId: (req.headers['x-drvo-project'] as string) || null, taskId: (req.headers['x-drvo-task'] as string) || null, note: req.headers['x-drvo-note'] ? decodeURIComponent(String(req.headers['x-drvo-note'])) : null });
        return send(200, r);
      }
      if (req.method === 'GET' && parts[0] === 'files' && parts[1]) {
        const f = await fileInfo(pool, cfg.filesDir, Number(parts[1]));
        if (!f || !fs.existsSync(f.path)) return send(404, { error: 'file-not-found' });
        res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': String(f.size), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, ...cors });
        return fs.createReadStream(f.path).pipe(res);
      }
      return send(404, { error: 'not-found' });
    } catch (e: any) {
      log(`error ${req.method} ${req.url}: ${e?.message || e}`);
      return send(e?.status || 500, { error: String(e?.message || e).slice(0, 300) });
    }
  });
  server.on('error', (e: any) => {
    log(e?.code === 'EADDRINUSE' ? `Port ${cfg.port} is already in use (is the backend already running?).` : `server error: ${e?.message || e}`);
    process.exit(1);
  });
  server.listen(cfg.port, '127.0.0.1', () => log(`Listening on ${self}`));
  const shutdown = async () => { log('Stopping.'); for (const jobs of Object.values(cliJobs)) jobs.shutdown(); server.close(); await pool.close().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, pool, cfg };
}

if (require.main === module) {
  start().catch((e) => { console.error(`STARTUP FAILED: ${e?.message || e}`); process.exit(1); });
}
