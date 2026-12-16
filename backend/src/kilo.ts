// Kilo CLI provider definition for the shared durable CLI job lifecycle.
// Kilo CLI uses the same JSON event stream as OpenCode; only the executable,
// default free model, validation and privacy defaults differ.
import { createCliJobs, type CliJob, type CliOptions, type CliProvider } from './cli-jobs';
import { OPENCODE_PROVIDER } from './opencode';

export const DEFAULT_KILO_MODEL = 'kilo/upstage/solar-mini-4-5-free';
export const MAX_KILO_PROMPT_CHARS = 200_000;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

export type KiloJobStatus = CliJob['status'];
export type KiloJob = CliJob;
export type KiloOptions = CliOptions;

export const KILO_PROVIDER: CliProvider = {
  ...OPENCODE_PROVIDER,
  id: 'kilo',
  defaultCommand: 'kilo',
  commandEnv: 'DRVO_KILO_BIN',
  defaultModel: DEFAULT_KILO_MODEL,
  modelEnv: 'DRVO_KILO_MODEL',
  modelPattern: MODEL,
  maxPromptChars: MAX_KILO_PROMPT_CHARS,
  env: { KILO_TELEMETRY_LEVEL: 'off' },
};

export function createKiloJobs(options: KiloOptions) {
  return createCliJobs(options, KILO_PROVIDER);
}
