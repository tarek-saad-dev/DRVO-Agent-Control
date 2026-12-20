import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, CAPABILITIES, capabilityCell, supports, adapterForTarget, OfficialApiAdapter } from '../../src/adapters/capabilities.js';

test('three adapter categories exist and every adapter declares every capability', () => {
  const cats = new Set(Object.values(ADAPTERS).map((a) => a.category));
  assert.deepEqual([...cats].sort(), ['Chrome ChatGPT Adapter', 'Chrome Freebuff Adapter', 'Chrome Gemini Adapter', 'Local Mock Adapter', 'Official API Adapter']);
  for (const a of Object.values(ADAPTERS)) for (const c of CAPABILITIES) {
    assert.ok(a.capabilities[c.id], `${a.id} declares ${c.id}`);
    assert.ok(['yes', 'limited', 'no', 'not-implemented'].includes(a.capabilities[c.id].support));
  }
});

test('ChatGPT adapter: no autonomous execution, bounded response reading, per-send approval', () => {
  assert.equal(supports('chrome-chatgpt', 'autonomousExecution'), false);
  // Bounded last-reply capture for Auto Pilot is declared; task orchestration stays operator-mediated.
  assert.equal(supports('chrome-chatgpt', 'readResponse'), true);
  assert.equal(supports('chrome-chatgpt', 'submitCommand'), true);
  assert.equal(ADAPTERS['chrome-chatgpt'].capabilities.submitCommand.approval, 'per-send');
  assert.equal(adapterForTarget('chatgpt').id, 'chrome-chatgpt');
});

test('Freebuff adapter mirrors ChatGPT capabilities and target binding', () => {
  const a = ADAPTERS['chrome-freebuff'];
  assert.ok(a);
  assert.equal(adapterForTarget('freebuff').id, 'chrome-freebuff');
  assert.deepEqual(a.targets, ['freebuff']);
  assert.equal(a.live, true);
  assert.equal(supports('chrome-freebuff', 'autonomousExecution'), false);
  assert.equal(supports('chrome-freebuff', 'readResponse'), true);
  assert.equal(supports('chrome-freebuff', 'unattendedSubmission'), true);
  assert.equal(supports('chrome-freebuff', 'agentCommunication'), true);
  assert.equal(capabilityCell('chrome-freebuff', 'preparedInstructions').text, 'Supported · approval: per-send');
});

test('Gemini adapter mirrors ChatGPT capabilities and target binding', () => {
  const a = ADAPTERS['chrome-gemini'];
  assert.ok(a);
  assert.equal(adapterForTarget('gemini').id, 'chrome-gemini');
  assert.deepEqual(a.targets, ['gemini']);
  assert.equal(a.live, true);
  assert.equal(supports('chrome-gemini', 'autonomousExecution'), false);
  assert.equal(supports('chrome-gemini', 'readResponse'), true);
  assert.equal(supports('chrome-gemini', 'unattendedSubmission'), true);
  assert.equal(supports('chrome-gemini', 'agentCommunication'), true);
  assert.equal(capabilityCell('chrome-gemini', 'preparedInstructions').text, 'Supported · approval: per-send');
});

test('official API adapter is an interface only: nothing is available', async () => {
  for (const c of CAPABILITIES) {
    assert.equal(supports('official-api', c.id), false);
    assert.equal(capabilityCell('official-api', c.id).available, false);
  }
  await assert.rejects(new OfficialApiAdapter().dispatch(), /not-configured/);
});

test('display model never shows an unsupported capability as available', () => {
  for (const a of Object.keys(ADAPTERS)) for (const c of CAPABILITIES) {
    const cell = capabilityCell(a, c.id);
    const support = ADAPTERS[a].capabilities[c.id].support;
    if (support === 'no' || support === 'not-implemented' || ADAPTERS[a].status !== 'available') {
      assert.equal(cell.available, false, `${a}.${c.id}`);
      assert.ok(!/^Supported/.test(cell.text), `${a}.${c.id} text "${cell.text}"`);
    }
  }
  assert.equal(capabilityCell('nope', 'submitCommand').available, false);
});
