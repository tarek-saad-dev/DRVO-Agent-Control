// Shared durable CLI job lifecycle. Provider modules supply only the executable,
// argument list, JSON-event parser, validation patterns and error code prefix.
// One stable isolated git worktree and branch belongs to each Worker and is
// reused across tasks and backend restarts; dirty files and unpublished commits
// are never deleted or reset.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_JOBS = 200;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 2_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const START_KEYS = ['attemptId', 'prompt', 'model', 'projectDir', 'sessionId', 'workerId'];

export type CliJobStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface CliTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
  total: number;
}

export interface CliJob {
  id: string;
  attemptId: string;
  provider: string;
  workerId: string | null;
  model: string;
  promptHash: string;
  projectDir: string;
  workDir: string;
  branch: string | null;
  requestedSessionId: string | null;
  status: CliJobStatus;
  reply: string | null;
  sessionId: string | null;
  tokens: CliTokens;
  cost: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface CliParseState {
  texts: string[];
  sessionId: string | null;
  cost: number;
  tokens: CliTokens;
  rateLimited: boolean;
}

export interface CliProvider {
  id: string;
  defaultCommand: string;
  commandEnv: string;
  defaultModel: string;
  modelEnv: string;
  modelPattern: RegExp;
  sessionPattern: RegExp;
  maxPromptChars: number;
  rateLimitPattern: RegExp;
  env?: Record<string, string>;
  buildArgs(job: { model: string; requestedSessionId: string | null }): string[];
  /** Parse one decoded JSON event. Return true when the event signals a rate limit. */
  parseEvent(event: any, state: CliParseState): boolean;
}

export interface CliOptions {
  dataDir: string;
  command?: string;
  model?: string;
  spawnProcess?: typeof spawn;
  pickDirectory?: (startDir?: string | null) => Promise<string | null>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxJobs?: number;
}

type StartBody = { attemptId?: unknown; prompt?: unknown; model?: unknown; projectDir?: unknown; sessionId?: unknown; workerId?: unknown };

type Running = {
  job: CliJob;
  child: ChildProcess;
  timer: NodeJS.Timeout;
  cancelled: boolean;
  done: boolean;
  kill: () => void;
};

export function emptyTokens(): CliTokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 };
}

function httpError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function copyJob(job: CliJob): CliJob {
  return { ...job, tokens: { ...job.tokens, cache: { ...job.tokens.cache } } };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createCliJobs(options: CliOptions, provider: CliProvider) {
  const pid = provider.id;
  const root = path.join(options.dataDir, pid);
  const jobsDir = path.join(root, 'jobs');
  const workspace = path.join(root, 'workspace');
  const worktreesRoot = path.join(root, 'worktrees');
  const bindingsFile = path.join(root, 'bindings.json');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const command = options.command || process.env[provider.commandEnv] || provider.defaultCommand;
  const defaultModel = options.model || process.env[provider.modelEnv] || provider.defaultModel;
  const spawnProcess = options.spawnProcess || spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const maxJobs = options.maxJobs ?? MAX_JOBS;
  const jobs = new Map<string, CliJob>();
  const running = new Map<string, Running>();
  const waiters = new Map<string, Set<() => void>>();
  const activeWorkers = new Map<string, string>();
  const activeProjects = new Set<string>();
  const bindings: { sessions: Record<string, string>; workers: Record<string, string> } = { sessions: {}, workers: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw.sessions || {})) {
        if (typeof value === 'string') bindings.sessions[key] = value;
      }
      for (const [key, value] of Object.entries(raw.workers || {})) {
        if (typeof value === 'string') bindings.workers[key] = value;
      }
    }
  } catch { /* no bindings yet, or torn file */ }
  const now = () => Date.now();

  function file(id: string) { return path.join(jobsDir, `${id}.json`); }

  function persist(job: CliJob) {
    const tmp = file(job.id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(job), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file(job.id));
  }

  function saveBindings() {
    try {
      const tmp = bindingsFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(bindings), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, bindingsFile);
    } catch { /* best effort; the in-memory binding still holds */ }
  }

  function bindSession(sessionId: string | null, projectDir: string) {
    if (!sessionId || bindings.sessions[sessionId]) return;
    bindings.sessions[sessionId] = projectDir;
    saveBindings();
  }

  function validJob(raw: any): raw is CliJob {
    return raw && typeof raw.id === 'string' && UUID.test(raw.id) && typeof raw.promptHash === 'string' &&
      typeof raw.model === 'string' && typeof raw.status === 'string' && raw.tokens && typeof raw.tokens === 'object';
  }

  function validProjectDir(value: string): string | null {
    if (!value.trim() || !path.isAbsolute(value)) return null;
    const resolved = path.resolve(value.trim());
    try { return fs.statSync(resolved).isDirectory() ? resolved : null; } catch { return null; }
  }

  function claimActive(job: CliJob) {
    if (job.workerId) activeWorkers.set(job.workerId, job.id);
    else activeProjects.add(job.projectDir);
  }

  function releaseActive(job: CliJob) {
    if (job.workerId) {
      if (activeWorkers.get(job.workerId) === job.id) activeWorkers.delete(job.workerId);
    } else activeProjects.delete(job.projectDir);
  }

  function git(args: string[], cwd: string, timeout = 30_000) {
    try {
      return spawnSync('git', ['-C', cwd, ...args], { windowsHide: true, timeout, encoding: 'utf8' });
    } catch { return null; }
  }

  function isGitWorkTree(dir: string): boolean {
    const r = git(['rev-parse', '--is-inside-work-tree'], dir, 10_000);
    return !!r && r.status === 0 && String(r.stdout || '').trim() === 'true';
  }

  function workerBranch(workerId: string) {
    return `drvo/worker-${workerId}`;
  }

  function prepareWorktree(job: CliJob): { ok: boolean; error?: string } {
    if (!job.workerId) {
      job.workDir = job.projectDir;
      job.branch = null;
      return { ok: true };
    }
    const dir = path.join(worktreesRoot, job.workerId);
    const resolvedRoot = path.resolve(worktreesRoot) + path.sep;
    if (!path.resolve(dir).startsWith(resolvedRoot)) return { ok: false, error: `${pid}-worktree-failed` };
    const branch = workerBranch(job.workerId);
    job.workDir = dir;
    job.branch = branch;
    // An existing worker worktree is always reused as-is: never delete, reset
    // or clean it, so dirty files and unpublished commits survive.
    if (fs.existsSync(dir)) {
      try {
        if (!fs.statSync(dir).isDirectory() || !isGitWorkTree(dir)) {
          return { ok: false, error: `${pid}-worktree-unavailable` };
        }
        return { ok: true };
      } catch { return { ok: false, error: `${pid}-worktree-unavailable` }; }
    }
    if (!isGitWorkTree(job.projectDir)) return { ok: false, error: `${pid}-worktree-unavailable` };
    const exists = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], job.projectDir, 10_000);
    const added = exists && exists.status === 0
      ? git(['worktree', 'add', dir, branch], job.projectDir)
      : git(['worktree', 'add', '-b', branch, dir, 'HEAD'], job.projectDir);
    if (!added || added.status !== 0 || !fs.existsSync(dir)) return { ok: false, error: `${pid}-worktree-failed` };
    return { ok: true };
  }

  // Load durable receipts. A process that was mid-run when the backend stopped can never be
  // resumed or silently retried; it becomes a visible interrupted outcome. Worktrees stay.
  for (const name of fs.readdirSync(jobsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name), 'utf8'));
      if (!validJob(raw) || `${raw.id}.json` !== name) continue;
      raw.provider = typeof (raw as any).provider === 'string' ? (raw as any).provider : pid;
      raw.tokens = { ...emptyTokens(), ...raw.tokens, cache: { ...emptyTokens().cache, ...(raw.tokens.cache || {}) } };
      raw.reply = typeof raw.reply === 'string' ? raw.reply : null;
      raw.sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : null;
      raw.error = typeof raw.error === 'string' ? raw.error : null;
      raw.cost = typeof raw.cost === 'number' && Number.isFinite(raw.cost) ? raw.cost : 0;
      raw.projectDir = typeof raw.projectDir === 'string' && path.isAbsolute(raw.projectDir) ? raw.projectDir : workspace;
      raw.workDir = typeof raw.workDir === 'string' && raw.workDir ? raw.workDir : raw.projectDir;
      raw.workerId = typeof (raw as any).workerId === 'string' && WORKER.test((raw as any).workerId) ? (raw as any).workerId : null;
      raw.branch = typeof (raw as any).branch === 'string' ? (raw as any).branch : null;
      raw.requestedSessionId = typeof raw.requestedSessionId === 'string' ? raw.requestedSessionId : null;
      if (raw.status === 'running') {
        raw.status = 'interrupted';
        raw.error = 'backend-restarted';
        raw.finishedAt = now();
        persist(raw);
      }
      bindSession(raw.sessionId, raw.projectDir);
      jobs.set(raw.id, raw);
    } catch { /* Ignore a torn or foreign file; never let it block startup. */ }
  }

  function notify(id: string) {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const wake of [...set]) wake();
  }

  function prune() {
    const terminal = [...jobs.values()].filter(j => j.status !== 'running').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    for (const old of terminal.slice(maxJobs)) {
      jobs.delete(old.id);
      try { fs.unlinkSync(file(old.id)); } catch { /* already gone */ }
    }
  }
  prune();

  function finalize(job: CliJob, status: CliJobStatus, patch: Partial<CliJob> = {}) {
    if (job.status !== 'running') return;
    Object.assign(job, patch, { status, finishedAt: now() });
    const entry = running.get(job.id);
    if (entry) {
      entry.done = true;
      clearTimeout(entry.timer);
      running.delete(job.id);
    }
    releaseActive(job);
    bindSession(job.sessionId, job.projectDir);
    try { persist(job); } catch { /* in-memory receipt still serves this process */ }
    prune();
    notify(job.id);
  }

  function killTree(entry: Running) {
    try {
      if (process.platform === 'win32' && !options.spawnProcess && entry.child.pid) {
        spawnSync('taskkill', ['/pid', String(entry.child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 });
      } else entry.kill();
    } catch { /* best effort; terminal state is already durable */ }
  }

  function terminate(entry: Running, status: CliJobStatus, error: string) {
    if (entry.done) return;
    entry.cancelled = status === 'cancelled';
    killTree(entry);
    finalize(entry.job, status, { error });
  }

  function terminateRateLimited(entry: Running, state: CliParseState) {
    if (entry.done) return;
    entry.cancelled = false;
    killTree(entry);
    finalize(entry.job, 'failed', {
      error: `${pid}-rate-limited`, reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
    });
  }

  function parseLine(line: string, state: CliParseState): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let event: any;
    try { event = JSON.parse(trimmed); } catch { return false; }
    if (!event || typeof event !== 'object') return false;
    return provider.parseEvent(event, state) === true;
  }

  function launch(job: CliJob, prompt: string) {
    const state: CliParseState = {
      texts: [], sessionId: job.requestedSessionId, cost: 0, tokens: emptyTokens(), rateLimited: false,
    };
    const prepared = prepareWorktree(job);
    if (!prepared.ok) {
      finalize(job, 'failed', { error: prepared.error || `${pid}-worktree-failed` });
      return;
    }
    claimActive(job);
    try { persist(job); } catch { /* the initial running receipt is already durable */ }
    const args = provider.buildArgs(job);
    let shell = false;
    try { shell = process.platform === 'win32' && !/\.exe$/i.test(command); } catch { shell = false; }
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, {
        cwd: job.workDir,
        env: { ...process.env, NO_COLOR: '1', ...(provider.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell,
      });
    } catch {
      finalize(job, 'failed', { error: `${pid}-spawn-failed` });
      return;
    }
    const entry: Running = {
      job, child, cancelled: false, done: false,
      timer: setTimeout(() => terminate(entry, 'failed', `${pid}-timeout`), timeoutMs),
      kill: () => { try { child.kill(); } catch { /* already exited */ } },
    };
    running.set(job.id, entry);
    let buffer = '', stderr = '', outputBytes = 0, lineBytes = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    let flushPending = () => {
      if (!buffer) return false;
      const limited = parseLine(buffer, state);
      buffer = '';
      return limited;
    };
    child.on('error', () => { if (!entry.done) finalize(job, 'failed', { error: `${pid}-spawn-failed` }); });
    child.stdin?.on('error', () => { /* CLI may exit before reading all stdin */ });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (entry.done) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        terminate(entry, 'failed', `${pid}-output-limit`);
        return;
      }
      buffer += data.length ? stdoutDecoder.write(data) : '';
      lineBytes += data.length;
      if (lineBytes > maxOutputBytes) {
        terminate(entry, 'failed', `${pid}-output-limit`);
        return;
      }
      let newline: number, limited = false;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lineBytes = 0;
        if (parseLine(line, state)) { limited = true; break; }
      }
      if (limited) terminateRateLimited(entry, state);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (entry.done) return;
      stderr = (stderr + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-MAX_STDERR_CHARS);
    });
    child.on('close', (code: number | null, signal: string | null) => {
      if (entry.done) return;
      buffer += stdoutDecoder.end();
      state.rateLimited = flushPending() || state.rateLimited;
      if (entry.cancelled) {
        finalize(job, 'cancelled', { error: 'cancelled' });
        return;
      }
      if (state.rateLimited || provider.rateLimitPattern.test(stderr)) {
        finalize(job, 'failed', {
          error: `${pid}-rate-limited`, reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
        });
        return;
      }
      if (code !== 0) {
        finalize(job, 'failed', {
          error: code === null ? `${pid}-signal-${signal || 'unknown'}` : `${pid}-exit-${code}`,
          reply: state.texts.length ? state.texts.join('') : null,
          sessionId: state.sessionId,
          tokens: state.tokens,
          cost: state.cost,
        });
        return;
      }
      const reply = state.texts.join('');
      if (!reply.trim()) {
        finalize(job, 'failed', {
          error: `${pid}-empty-reply`, reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
        });
        return;
      }
      finalize(job, 'completed', {
        reply, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost, error: null,
      });
    });
    try {
      // The operator prompt is sent over stdin, never interpolated into a shell command line.
      child.stdin?.end(prompt, 'utf8');
    } catch { /* stdin closed before write; close handler reports failure */ }
  }

  function start(body: StartBody) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(k => !START_KEYS.includes(k))) {
      throw httpError(`invalid-${pid}-job`, 400);
    }
    const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
    if (!UUID.test(attemptId)) throw httpError(`invalid-${pid}-job`, 400);
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > provider.maxPromptChars) {
      throw httpError(`invalid-${pid}-job`, 400);
    }
    const model = body.model === undefined ? defaultModel : typeof body.model === 'string' ? body.model : '';
    if (!provider.modelPattern.test(model)) throw httpError(`invalid-${pid}-job`, 400);
    const projectDir = body.projectDir === undefined ? workspace :
      typeof body.projectDir === 'string' ? validProjectDir(body.projectDir) : null;
    if (!projectDir) throw httpError(`invalid-${pid}-job`, 400);
    let requestedSessionId: string | null = null;
    if (body.sessionId !== undefined && body.sessionId !== null) {
      if (typeof body.sessionId !== 'string' || !provider.sessionPattern.test(body.sessionId)) throw httpError(`invalid-${pid}-job`, 400);
      requestedSessionId = body.sessionId;
    }
    let workerId: string | null = null;
    if (body.workerId !== undefined && body.workerId !== null) {
      if (typeof body.workerId !== 'string' || !WORKER.test(body.workerId)) throw httpError(`invalid-${pid}-job`, 400);
      workerId = body.workerId;
    }
    const promptHash = sha256(body.prompt);
    const existing = jobs.get(attemptId);
    if (existing) {
      if (existing.promptHash !== promptHash || existing.model !== model || existing.projectDir !== projectDir ||
          (existing.requestedSessionId || null) !== requestedSessionId || (existing.workerId || null) !== workerId) {
        throw httpError(`${pid}-job-conflict`, 409);
      }
      return copyJob(existing);
    }
    if (workerId && bindings.workers[workerId] && bindings.workers[workerId] !== projectDir) {
      throw httpError(`${pid}-worker-project-mismatch`, 409);
    }
    if (requestedSessionId && bindings.sessions[requestedSessionId] && bindings.sessions[requestedSessionId] !== projectDir) {
      throw httpError(`${pid}-session-project-mismatch`, 409);
    }
    if (workerId && activeWorkers.has(workerId)) throw httpError(`${pid}-worker-busy`, 409);
    if (!workerId && activeProjects.has(projectDir)) throw httpError(`${pid}-project-busy`, 409);
    const job: CliJob = {
      id: attemptId,
      attemptId,
      provider: pid,
      workerId,
      model,
      promptHash,
      projectDir,
      workDir: projectDir,
      branch: null,
      requestedSessionId,
      status: 'running',
      reply: null,
      sessionId: null,
      tokens: emptyTokens(),
      cost: 0,
      error: null,
      createdAt: now(),
      startedAt: now(),
      finishedAt: null,
    };
    if (workerId) { bindings.workers[workerId] = projectDir; saveBindings(); }
    bindSession(requestedSessionId, projectDir);
    // Persist before spawning so a crash cannot leave an unknown unrecorded execution.
    persist(job);
    jobs.set(attemptId, job);
    launch(job, body.prompt);
    return copyJob(jobs.get(attemptId) || job);
  }

  function get(id: string) {
    if (!UUID.test(id)) return null;
    const job = jobs.get(id);
    return job ? copyJob(job) : null;
  }

  function cancel(id: string) {
    if (!UUID.test(id)) return null;
    const job = jobs.get(id);
    if (!job) return null;
    if (job.status !== 'running') return copyJob(job);
    const entry = running.get(id);
    if (entry) terminate(entry, 'cancelled', 'cancelled');
    else finalize(job, 'cancelled', { error: 'cancelled' });
    return copyJob(jobs.get(id) || job);
  }

  function waitForJob(id: string, waitMs: number, signal?: AbortSignal): Promise<CliJob | null> {
    if (!UUID.test(id)) return Promise.resolve(null);
    const job = jobs.get(id);
    if (!job) return Promise.resolve(null);
    if (job.status !== 'running') return Promise.resolve(copyJob(job));
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        const set = waiters.get(id);
        if (set) { set.delete(finish); if (!set.size) waiters.delete(id); }
        const current = jobs.get(id);
        resolve(current ? copyJob(current) : null);
      };
      const timer = setTimeout(finish, Math.max(0, Math.min(30_000, waitMs)));
      let set = waiters.get(id);
      if (!set) waiters.set(id, set = new Set());
      set.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  function defaultPickDirectory(startDir: string | null): Promise<string | null> {
    if (process.platform !== 'win32') return Promise.resolve(null);
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; " +
      "$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Select an OpenCode project directory'; " +
      "$d.ShowNewFolderButton=$true; if($env:DRVO_OPENCODE_START_DIR){$d.SelectedPath=$env:DRVO_OPENCODE_START_DIR}; " +
      "if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::Out.Write($d.SelectedPath)}";
    return new Promise(resolve => {
      let child: ChildProcess;
      try {
        child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, DRVO_OPENCODE_START_DIR: startDir || '' },
        });
      } catch { resolve(null); return; }
      let output = '', settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } finish(null); }, 120_000);
      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (output.length < 4096) output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });
      child.on('error', () => finish(null));
      child.on('close', code => {
        if (code !== 0) { finish(null); return; }
        finish(validProjectDir(output.trim()));
      });
    });
  }

  async function pickDirectory(startDir?: unknown) {
    const start = typeof startDir === 'string' ? validProjectDir(startDir) : null;
    let chosen: string | null;
    try {
      chosen = options.pickDirectory ? await options.pickDirectory(start) : await defaultPickDirectory(start);
    } catch { throw httpError(`${pid}-directory-failed`, 500); }
    if (chosen === null || chosen === undefined || chosen === '') return { cancelled: true, path: null };
    const dir = typeof chosen === 'string' ? validProjectDir(chosen) : null;
    if (!dir) throw httpError(`invalid-${pid}-project-dir`, 400);
    return { cancelled: false, path: dir };
  }

  function shutdown() {
    for (const entry of [...running.values()]) {
      entry.cancelled = false;
      killTree(entry);
      finalize(entry.job, 'interrupted', { error: 'backend-shutdown' });
    }
  }

  // Safe cleanup for unused worker worktrees. Only a clean worktree whose branch
  // has no commits missing from the project HEAD is removed, and never with force.
  // Dirty files, untracked files, unpublished commits and active workers are kept.
  function cleanupWorktrees(keep: string[] = []) {
    const keepSet = new Set(keep);
    const removed: string[] = [];
    let names: string[] = [];
    try { names = fs.readdirSync(worktreesRoot); } catch { return { removed }; }
    for (const name of names) {
      if (!WORKER.test(name) || keepSet.has(name) || activeWorkers.has(name)) continue;
      const dir = path.join(worktreesRoot, name);
      try {
        if (!fs.statSync(dir).isDirectory() || !isGitWorkTree(dir)) continue;
      } catch { continue; }
      const branch = workerBranch(name);
      const status = git(['status', '--porcelain', '--untracked-files=all'], dir, 10_000);
      if (!status || status.status !== 0 || String(status.stdout || '').trim()) continue;
      const current = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, 10_000);
      if (!current || current.status !== 0 || String(current.stdout || '').trim() !== branch) continue;
      const projectDir = bindings.workers[name];
      if (!projectDir || !isGitWorkTree(projectDir)) continue;
      const contained = git(['merge-base', '--is-ancestor', branch, 'HEAD'], projectDir, 10_000);
      if (!contained || contained.status !== 0) continue;
      const removal = git(['worktree', 'remove', dir], projectDir, 30_000);
      if (!removal || removal.status !== 0 || fs.existsSync(dir)) continue;
      git(['branch', '-d', branch], projectDir, 10_000);
      removed.push(name);
    }
    return { removed };
  }

  return { start, get, cancel, wait: waitForJob, pickDirectory, cleanupWorktrees, shutdown, jobsDir, workspace, worktreesRoot, provider: pid };
}
