// Claude Code CLI provider definition for the shared durable CLI job lifecycle.
// Authentication uses the installed Claude Code CLI login (Claude Pro/Max
// subscription or API key); DRVO stores no Claude credentials. Only the command,
// argument list and JSON-event parsing are Claude-specific.
import {
  createCliJobs, emptyTokens,
  type CliJob, type CliOptions, type CliParseState, type CliProvider, type CliTokens,
} from './cli-jobs';

export const DEFAULT_CLAUDE_MODEL = 'sonnet';
export const MAX_CLAUDE_PROMPT_CHARS = 200_000;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RATE_LIMIT = /(rate[\s_-]*limit|too many requests|status(?:\s*code)?\s*[:=]?\s*429|\b429\b|hit your limit|usage limit|throttl)/i;

export type ClaudeJobStatus = CliJob['status'];
export type ClaudeTokens = CliTokens;
export type ClaudeJob = CliJob;
export type ClaudeOptions = CliOptions;

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export const CLAUDE_PROVIDER: CliProvider = {
  id: 'claude',
  defaultCommand: 'claude',
  commandEnv: 'DRVO_CLAUDE_BIN',
  defaultModel: DEFAULT_CLAUDE_MODEL,
  modelEnv: 'DRVO_CLAUDE_MODEL',
  modelPattern: MODEL,
  sessionPattern: SESSION,
  maxPromptChars: MAX_CLAUDE_PROMPT_CHARS,
  rateLimitPattern: RATE_LIMIT,
  env: { DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' },
  buildArgs(job) {
    // The prompt arrives over stdin; permission bypass lets the worker edit and
    // test inside its isolated per-Worker git worktree without interactive prompts.
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', job.model, '--permission-mode', 'bypassPermissions'];
    if (job.requestedSessionId) args.push('--resume', job.requestedSessionId);
    return args;
  },
  parseEvent(event, state: CliParseState) {
    const sid = typeof event.session_id === 'string' ? event.session_id : null;
    if (sid && SESSION.test(sid)) state.sessionId = sid;
    const type = String(event.type || '');
    if (type === 'rate_limit_event' && event.rate_limit_info && typeof event.rate_limit_info === 'object') {
      const status = String((event.rate_limit_info as any).status || '').toLowerCase();
      if (status === 'rejected') { state.rateLimited = true; return true; }
    }
    if (type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length) state.texts.push(block.text);
      }
    }
    if (type === 'result') {
      state.cost += num(event.total_cost_usd);
      const usage = event.usage && typeof event.usage === 'object' ? event.usage : null;
      if (usage) {
        state.tokens.input += num(usage.input_tokens);
        state.tokens.output += num(usage.output_tokens);
        state.tokens.cache.read += num(usage.cache_read_input_tokens);
        state.tokens.cache.write += num(usage.cache_creation_input_tokens);
        state.tokens.total = state.tokens.input + state.tokens.output + state.tokens.reasoning;
      }
      const failed = event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'));
      if (failed) {
        let blob = `${event.subtype || ''} ${typeof event.result === 'string' ? event.result : ''}`;
        if (event.error) { try { blob += ' ' + JSON.stringify(event.error); } catch { /* non-serializable error */ } }
        if (RATE_LIMIT.test(blob)) { state.rateLimited = true; return true; }
        return false;
      }
      // The final result event carries the complete reply; prefer it over streamed text.
      if (typeof event.result === 'string' && event.result.trim()) state.texts = [event.result];
    }
    return false;
  },
};

export function createClaudeJobs(options: ClaudeOptions) {
  return createCliJobs(options, CLAUDE_PROVIDER);
}

// Re-exported so callers and tests can share the token shape without importing cli-jobs directly.
export { emptyTokens };
