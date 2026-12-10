// Reproducible, self-verifying live harness.
//
// Generates a one-shot snippet for running DRVO's page engine (src/adapters/page-agent.js) through an
// external page-script adapter (e.g. Claude in Chrome) on a TEST conversation. The snippet:
//   * contains the engine source verbatim (the engine source is plain ASCII with no escape
//     sequences, so any text transport preserves it byte-for-byte),
//   * embeds the expected SHA-256 of the engine and selectors and recomputes both in the page,
//   * REFUSES to run when either hash differs, when the page is not the given conversation,
//     or (submit mode) when a submission already ran in this page.
//
// Usage:
//   node tools/live-harness.mjs /c/<id> --probe            # read-only check, never sends
//   node tools/live-harness.mjs /c/<id> ["command"]         # single submission
//   add --out <file> to write the snippet to a file instead of stdout
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pageAgent, SELECTORS } from '../src/adapters/page-agent.js';

export const sha256 = (t) => createHash('sha256').update(t, 'utf8').digest('hex');

export function engineIdentity() {
  const fn = pageAgent.toString();
  const sel = JSON.stringify(SELECTORS);
  return { fn, sel, fnSha: sha256(fn), selSha: sha256(sel), asciiOnly: /^[\x09\x0a\x0d\x20-\x7e]*$/.test(fn + sel), noUnicodeEscapes: !/\\u/.test(fn + sel) };
}

export function buildHarness({ path, command = 'Respond with DRVO_CONTROL_TEST_OK only.', probe = false }) {
  if (!/^\/(?:g\/[^/]+\/)?c\/[A-Za-z0-9-]{8,}$/.test(path || '')) throw new Error('path must look like /c/<conversation-id>');
  const id = engineIdentity();
  if (!id.asciiOnly || !id.noUnicodeEscapes) throw new Error('engine source must be plain ASCII without \\u escapes (reproducibility)');
  const snippet = `const __drvoRun = async () => {
${id.fn}
const SEL = ${id.sel};
const EXPECT = { fn: ${JSON.stringify(id.fnSha)}, sel: ${JSON.stringify(id.selSha)} };
const P = ${JSON.stringify(path)};
const hex = async (t) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))).map((b) => b.toString(16).padStart(2, '0')).join('');
const identity = { fnMatch: (await hex(pageAgent.toString())) === EXPECT.fn, selMatch: (await hex(JSON.stringify(SEL))) === EXPECT.sel };
if (!identity.fnMatch || !identity.selMatch) return { status: 'refused', reason: 'engine identity mismatch', identity };
if (location.pathname.replace(/\\/+$/, '') !== P) return { status: 'refused', reason: 'wrong conversation', identity };
${probe ? '' : `if (window.__drvoLiveSubmitDone) return { status: 'refused', reason: 'single live submission already executed in this page', identity };
window.__drvoLiveSubmitDone = true;`}
const result = await pageAgent(${JSON.stringify(probe ? 'probe' : 'submit')}, { expectedPath: P, command: ${JSON.stringify(command)}, selectors: SEL, verifyTimeoutMs: 10000 });
return { identity, mode: ${JSON.stringify(probe ? 'probe' : 'submit')}, result };
};
await __drvoRun();`;
  return { snippet, ...id };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : null;
  const pos = args.filter((a, i) => !a.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));
  try {
    const h = buildHarness({ path: pos[0], command: pos[1], probe: args.includes('--probe') });
    console.error(`pageAgent sha256: ${h.fnSha}\nselectors sha256: ${h.selSha}\nmode: ${args.includes('--probe') ? 'probe (no send)' : 'submit (single)'}`);
    if (out) writeFileSync(out, h.snippet); else console.log(h.snippet);
  } catch (e) {
    console.error(e.message);
    console.error('Usage: node tools/live-harness.mjs /c/<conversation-id> ["command"] [--probe] [--out file]');
    process.exit(1);
  }
}
