// Shared bounded mission payload limits. Ordinary commands and Auto Continue retain 4000.
export const MISSION_PACKET_MAX = 100_000;
export const MISSION_INSTRUCTION_MAX = 120_000;
export const REPORT_LIMITS = Object.freeze({ summary: 20_000, remaining: 10_000, proposedNext: 10_000, notes: 20_000, evidence: 30_000, refs: 100, refLength: 250, tests: 100, testName: 120, testNote: 5_000 });
