import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHarness, engineIdentity, sha256 } from '../../tools/live-harness.mjs';

test('engine source is plain ASCII without unicode escapes (transport-safe)', () => {
  const id = engineIdentity();
  assert.equal(id.asciiOnly, true);
  assert.equal(id.noUnicodeEscapes, true);
});

test('harness embeds the engine verbatim and its expected hashes', () => {
  const h = buildHarness({ path: '/c/00000000-0000-4000-8000-000000000001', probe: true });
  assert.ok(h.snippet.includes(h.fn));
  assert.ok(h.snippet.includes(h.fnSha) && h.snippet.includes(h.selSha));
  assert.equal(sha256(h.fn), h.fnSha);
  assert.ok(!h.snippet.includes('__drvoLiveSubmitDone = true'), 'probe mode never arms a submission');
});

test('harness is deterministic (reproducible build)', () => {
  const a = buildHarness({ path: '/c/00000000-0000-4000-8000-000000000001' });
  const b = buildHarness({ path: '/c/00000000-0000-4000-8000-000000000001' });
  assert.equal(a.snippet, b.snippet);
  assert.ok(a.snippet.includes('__drvoLiveSubmitDone = true'));
});

test('harness rejects non-conversation paths', () => {
  assert.throws(() => buildHarness({ path: '/' }));
  assert.throws(() => buildHarness({ path: 'https://chatgpt.com/c/abc' }));
});

test('generated snippet parses as an async function body', () => {
  const { snippet } = buildHarness({ path: '/c/00000000-0000-4000-8000-000000000001', probe: true });
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  assert.doesNotThrow(() => new AsyncFn(snippet));
});
