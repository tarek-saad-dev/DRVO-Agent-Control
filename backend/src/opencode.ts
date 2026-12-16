// Native OpenCode CLI workers. One durable local job per relay attempt: the CLI runs on this
// Windows node in the selected project directory (or an isolated git worktree while that project
// is busy), JSON events are parsed once, and the complete reply, session id, token usage and
// cost are persisted under %LOCALAPPDATA%\DRVO\opencode before the extension can read them.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const MAX_OPENCODE_PROMPT_CHARS = 200_000;
const MAX_JOBS = 200;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 2_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RATE_LIMIT = /(rate[\s_-]*limit|too many requests|status(?:\s*code)?\s*[:=]?\s*429|\b429\b|quota|usage limit|throttl)/i;

export type OpenCodeJobStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface OpenCodeTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
  total: number;
}

export interface OpenCodeJob {
  id: string;
  attemptId: string;
  model: string;
  promptHash: string;
  projectDir: string;
  workDir: string;
  isolatedWorktree: boolean;
  requestedSessionId: string | null;
  status: OpenCodeJobStatus;
  reply: string | null;
  sessionId: string | null;
  tokens: OpenCodeTokens;
  cost: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface OpenCodeOptions {
  dataDir: string;
  command?: string;
  model?: string;
  spawnProcess?: typeof spawn;
  pickDirectory?: (startDir?: string | null) => Promise<string | null>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxJobs?: number;
}

type StartBody = { attemptId?: unknown; prompt?: unknown; model?: unknown; projectDir?: unknown; sessionId?: unknown };

type ParseState = {
  texts: string[];
  sessionId: string | null;
  cost: number;
  tokens: OpenCodeTokens;
  rateLimited: boolean;
};

type Running = {
  job: OpenCodeJob;
  child: ChildProcess;
  timer: NodeJS.Timeout;
  cancelled: boolean;
  done: boolean;
  kill: () => void;
};

function httpError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function emptyTokens(): OpenCodeTokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 };
}

function copyJob(job: OpenCodeJob): OpenCodeJob {
  return { ...job, tokens: { ...job.tokens, cache: { ...job.tokens.cache } } };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createOpenCodeJobs(options: OpenCodeOptions) {
  const root = path.join(options.dataDir, 'opencode');
  const jobsDir = path.join(root, 'jobs');
  const workspace = path.join(root, 'workspace');
  const worktreesRoot = path.join(root, 'worktrees');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const command = options.command || process.env.DRVO_OPENCODE_BIN || 'opencode';
  const defaultModel = options.model || process.env.DRVO_OPENCODE_MODEL || DEFAULT_OPENCODE_MODEL;
  const spawnProcess = options.spawnProcess || spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const maxJobs = options.maxJobs ?? MAX_JOBS;
  const jobs = new Map<string, OpenCodeJob>();
  const running = new Map<string, Running>();
  const waiters = new Map<string, Set<() => void>>();
  const activeProjects = new Map<string, Set<string>>();
  const now = () => Date.now();

  function file(id: string) { return path.join(jobsDir, `${id}.json`); }

  function persist(job: OpenCodeJob) {
    const tmp = file(job.id) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(job), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file(job.id));
  }

  function validJob(raw: any): raw is OpenCodeJob {
    return raw && typeof raw.id === 'string' && UUID.test(raw.id) && typeof raw.promptHash === 'string' &&
      typeof raw.model === 'string' && typeof raw.status === 'string' && raw.tokens && typeof raw.tokens === 'object';
  }

  function validProjectDir(value: string): string | null {
    if (!value.trim() || !path.isAbsolute(value)) return null;
    const resolved = path.resolve(value.trim());
    try { return fs.statSync(resolved).isDirectory() ? resolved : null; } catch { return null; }
  }

  function releaseActive(job: OpenCodeJob) {
    const set = activeProjects.get(job.projectDir);
    if (!set) return;
    set.delete(job.id);
    if (!set.size) activeProjects.delete(job.projectDir);
  }

  function cleanupIsolated(job: OpenCodeJob) {
    if (!job.isolatedWorktree || !job.workDir || job.workDir === job.projectDir) return;
    const resolvedRoot = path.resolve(worktreesRoot) + path.sep;
    if (!path.resolve(job.workDir).startsWith(resolvedRoot)) return;
    try { spawnSync('git', ['-C', job.projectDir, 'worktree', 'remove', '--force', job.workDir], { windowsHide: true, timeout: 10_000 }); } catch { /* best effort */ }
    try { if (fs.existsSync(job.workDir)) fs.rmSync(job.workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    try { spawnSync('git', ['-C', job.projectDir, 'worktree', 'prune'], { windowsHide: true, timeout: 10_000 }); } catch { /* best effort */ }
  }

  function isGitWorkTree(dir: string): boolean {
    try {
      const r = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, timeout: 10_000, encoding: 'utf8' });
      return r.status === 0 && String(r.stdout || '').trim() === 'true';
    } catch { return false; }
  }

  function createWorktree(job: OpenCodeJob): string | null {
    const dir = path.join(worktreesRoot, job.id);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* fresh path */ }
    try {
      const r = spawnSync('git', ['-C', job.projectDir, 'worktree', 'add', '--detach', dir, 'HEAD'], { windowsHide: true, timeout: 30_000, encoding: 'utf8' });
      return r.status === 0 && fs.existsSync(dir) ? dir : null;
    } catch { return null; }
  }

  // Load durable receipts. A process that was mid-run when the backend stopped can never be
  // resumed or silently retried; it becomes a visible interrupted outcome.
  for (const name of fs.readdirSync(jobsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name), 'utf8'));
      if (!validJob(raw) || `${raw.id}.json` !== name) continue;
      raw.tokens = { ...emptyTokens(), ...raw.tokens, cache: { ...emptyTokens().cache, ...(raw.tokens.cache || {}) } };
      raw.reply = typeof raw.reply === 'string' ? raw.reply : null;
      raw.sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : null;
      raw.error = typeof raw.error === 'string' ? raw.error : null;
      raw.cost = typeof raw.cost === 'number' && Number.isFinite(raw.cost) ? raw.cost : 0;
      raw.projectDir = typeof raw.projectDir === 'string' && path.isAbsolute(raw.projectDir) ? raw.projectDir : workspace;
      raw.workDir = typeof raw.workDir === 'string' && raw.workDir ? raw.workDir : raw.projectDir;
      raw.isolatedWorktree = raw.isolatedWorktree === true;
      raw.requestedSessionId = typeof raw.requestedSessionId === 'string' ? raw.requestedSessionId : null;
      if (raw.status === 'running') {
        raw.status = 'interrupted';
        raw.error = 'backend-restarted';
        raw.finishedAt = now();
        cleanupIsolated(raw);
        persist(raw);
      }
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
      cleanupIsolated(old);
      jobs.delete(old.id);
      try { fs.unlinkSync(file(old.id)); } catch { /* already gone */ }
    }
  }
  prune();

  function finalize(job: OpenCodeJob, status: OpenCodeJobStatus, patch: Partial<OpenCodeJob> = {}) {
    if (job.status !== 'running') return;
    Object.assign(job, patch, { status, finishedAt: now() });
    const entry = running.get(job.id);
    if (entry) {
      entry.done = true;
      clearTimeout(entry.timer);
      running.delete(job.id);
    }
    releaseActive(job);
    cleanupIsolated(job);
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

  function terminate(entry: Running, status: OpenCodeJobStatus, error: string) {
    if (entry.done) return;
    entry.cancelled = status === 'cancelled';
    killTree(entry);
    finalize(entry.job, status, { error });
  }

  function terminateRateLimited(entry: Running, state: ParseState) {
    if (entry.done) return;
    entry.cancelled = false;
    killTree(entry);
    finalize(entry.job, 'failed', {
      error: 'opencode-rate-limited', reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
    });
  }

  function rateLimitEvent(event: any, part: any): boolean {
    const errorLike = event.type === 'error' || String(event.type || '').toLowerCase().includes('error') || !!event.error ||
      !!(part && (part.type === 'error' || part.reason === 'error' || part.error));
    if (!errorLike) return false;
    let blob = '';
    try { blob = JSON.stringify(event); } catch { blob = String(event.error ?? ''); }
    return RATE_LIMIT.test(blob);
  }

  function parseLine(line: string, state: ParseState): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let event: any;
    try { event = JSON.parse(trimmed); } catch { return false; }
    if (!event || typeof event !== 'object') return false;
    const part = event.part && typeof event.part === 'object' ? event.part : null;
    const sid = typeof event.sessionID === 'string' ? event.sessionID : part && typeof part.sessionID === 'string' ? part.sessionID : null;
    if (sid) state.sessionId = sid;
    if (rateLimitEvent(event, part)) { state.rateLimited = true; return true; }
    if (event.type === 'text' && part && typeof part.text === 'string' && part.text.length) state.texts.push(part.text);
    if (event.type === 'step_finish' && part) {
      state.cost += num(part.cost);
      if (part.tokens && typeof part.tokens === 'object') {
        const t = part.tokens;
        state.tokens.input += num(t.input);
        state.tokens.output += num(t.output);
        state.tokens.reasoning += num(t.reasoning);
        if (t.cache && typeof t.cache === 'object') {
          state.tokens.cache.read += num(t.cache.read);
          state.tokens.cache.write += num(t.cache.write);
        }
        state.tokens.total = state.tokens.input + state.tokens.output + state.tokens.reasoning;
      }
    }
    return false;
  }

  function launch(job: OpenCodeJob, prompt: string) {
    const state: ParseState = {
      texts: [], sessionId: job.requestedSessionId, cost: 0, tokens: emptyTokens(), rateLimited: false,
    };
    let runDir = job.projectDir;
    let isolated = false;
    const active = activeProjects.get(job.projectDir);
    if (active && active.size) {
      if (!isGitWorkTree(job.projectDir)) {
        finalize(job, 'failed', { error: 'opencode-worktree-unavailable' });
        return;
      }
      const wt = createWorktree(job);
      if (!wt) {
        finalize(job, 'failed', { error: 'opencode-worktree-failed' });
        return;
      }
      runDir = wt;
      isolated = true;
    }
    job.workDir = runDir;
    job.isolatedWorktree = isolated;
    let activeSet = activeProjects.get(job.projectDir);
    if (!activeSet) activeProjects.set(job.projectDir, activeSet = new Set());
    activeSet.add(job.id);
    try { persist(job); } catch { /* the initial running receipt is already durable */ }
    const args = ['run', '--format', 'json', '--model', job.model];
    if (job.requestedSessionId) args.push('--session', job.requestedSessionId);
    let shell = false;
    try { shell = process.platform === 'win32' && !/\.exe$/i.test(command); } catch { shell = false; }
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, {
        cwd: runDir,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell,
      });
    } catch {
      finalize(job, 'failed', { error: 'opencode-spawn-failed' });
      return;
    }
    const entry: Running = {
      job, child, cancelled: false, done: false,
      timer: setTimeout(() => terminate(entry, 'failed', 'opencode-timeout'), timeoutMs),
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
    child.on('error', () => { if (!entry.done) finalize(job, 'failed', { error: 'opencode-spawn-failed' }); });
    child.stdin?.on('error', () => { /* CLI may exit before reading all stdin */ });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (entry.done) return;
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        terminate(entry, 'failed', 'opencode-output-limit');
        return;
      }
      buffer += data.length ? stdoutDecoder.write(data) : '';
      lineBytes += data.length;
      if (lineBytes > maxOutputBytes) {
        terminate(entry, 'failed', 'opencode-output-limit');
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
      if (state.rateLimited || RATE_LIMIT.test(stderr)) {
        finalize(job, 'failed', {
          error: 'opencode-rate-limited', reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
        });
        return;
      }
      if (code !== 0) {
        finalize(job, 'failed', {
          error: code === null ? `opencode-signal-${signal || 'unknown'}` : `opencode-exit-${code}`,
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
          error: 'opencode-empty-reply', reply: null, sessionId: state.sessionId, tokens: state.tokens, cost: state.cost,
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
        Object.keys(body).some(k => !['attemptId', 'prompt', 'model', 'projectDir', 'sessionId'].includes(k))) {
      throw httpError('invalid-opencode-job', 400);
    }
    const attemptId = typeof body.attemptId === 'string' ? body.attemptId : '';
    if (!UUID.test(attemptId)) throw httpError('invalid-opencode-job', 400);
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > MAX_OPENCODE_PROMPT_CHARS) {
      throw httpError('invalid-opencode-job', 400);
    }
    const model = body.model === undefined ? defaultModel : typeof body.model === 'string' ? body.model : '';
    if (!MODEL.test(model)) throw httpError('invalid-opencode-job', 400);
    const projectDir = body.projectDir === undefined ? workspace :
      typeof body.projectDir === 'string' ? validProjectDir(body.projectDir) : null;
    if (!projectDir) throw httpError('invalid-opencode-job', 400);
    let requestedSessionId: string | null = null;
    if (body.sessionId !== undefined && body.sessionId !== null) {
      if (typeof body.sessionId !== 'string' || !SESSION.test(body.sessionId)) throw httpError('invalid-opencode-job', 400);
      requestedSessionId = body.sessionId;
    }
    const promptHash = sha256(body.prompt);
    const existing = jobs.get(attemptId);
    if (existing) {
      if (existing.promptHash !== promptHash || existing.model !== model || existing.projectDir !== projectDir ||
          (existing.requestedSessionId || null) !== requestedSessionId) throw httpError('opencode-job-conflict', 409);
      return copyJob(existing);
    }
    const job: OpenCodeJob = {
      id: attemptId,
      attemptId,
      model,
      promptHash,
      projectDir,
      workDir: projectDir,
      isolatedWorktree: false,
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

  function waitForJob(id: string, waitMs: number, signal?: AbortSignal): Promise<OpenCodeJob | null> {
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
    } catch { throw httpError('opencode-directory-failed', 500); }
    if (chosen === null || chosen === undefined || chosen === '') return { cancelled: true, path: null };
    const dir = typeof chosen === 'string' ? validProjectDir(chosen) : null;
    if (!dir) throw httpError('invalid-opencode-project-dir', 400);
    return { cancelled: false, path: dir };
  }

  function shutdown() {
    for (const entry of [...running.values()]) {
      entry.cancelled = false;
      killTree(entry);
      finalize(entry.job, 'interrupted', { error: 'backend-shutdown' });
    }
  }

  return { start, get, cancel, wait: waitForJob, pickDirectory, shutdown, jobsDir, workspace, worktreesRoot };
}
