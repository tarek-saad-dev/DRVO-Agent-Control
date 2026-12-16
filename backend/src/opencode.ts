// OpenCode provider definition for the shared durable CLI job lifecycle.
// Only the command, argument list, JSON-event parsing and validation patterns
// are OpenCode-specific; execution, worktrees, receipts and restart handling
// live in cli-jobs.ts so other CLI providers can reuse the same lifecycle.
import {
  createCliJobs, emptyTokens,
  type CliJob, type CliOptions, type CliParseState, type CliProvider, type CliTokens,
} from './cli-jobs';

export const DEFAULT_OPENCODE_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const MAX_OPENCODE_PROMPT_CHARS = 200_000;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RATE_LIMIT = /(rate[\s_-]*limit|too many requests|status(?:\s*code)?\s*[:=]?\s*429|\b429\b|quota|usage limit|throttl)/i;

export type OpenCodeJobStatus = CliJob['status'];
export type OpenCodeTokens = CliTokens;
export type OpenCodeJob = CliJob;
export type OpenCodeOptions = CliOptions;

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export const OPENCODE_PROVIDER: CliProvider = {
  id: 'opencode',
  defaultCommand: 'opencode',
  commandEnv: 'DRVO_OPENCODE_BIN',
  defaultModel: DEFAULT_OPENCODE_MODEL,
  modelEnv: 'DRVO_OPENCODE_MODEL',
  modelPattern: MODEL,
  sessionPattern: SESSION,
  maxPromptChars: MAX_OPENCODE_PROMPT_CHARS,
  rateLimitPattern: RATE_LIMIT,
  buildArgs(job) {
    const args = ['run', '--format', 'json', '--model', job.model];
    if (job.requestedSessionId) args.push('--session', job.requestedSessionId);
    return args;
  },
  parseEvent(event, state: CliParseState) {
    const part = event.part && typeof event.part === 'object' ? event.part : null;
    const sid = typeof event.sessionID === 'string' ? event.sessionID : part && typeof part.sessionID === 'string' ? part.sessionID : null;
    if (sid) state.sessionId = sid;
    const errorLike = event.type === 'error' || String(event.type || '').toLowerCase().includes('error') || !!event.error ||
      !!(part && (part.type === 'error' || part.reason === 'error' || part.error));
    if (errorLike) {
      let blob = '';
      try { blob = JSON.stringify(event); } catch { blob = String(event.error ?? ''); }
      if (RATE_LIMIT.test(blob)) { state.rateLimited = true; return true; }
    }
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
  },
};

export function createOpenCodeJobs(options: OpenCodeOptions) {
  return createCliJobs(options, OPENCODE_PROVIDER);
}

// Re-exported so callers and tests can share the token shape without importing cli-jobs directly.
export { emptyTokens };
