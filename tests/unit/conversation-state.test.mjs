import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationMonitor } from '../../src/orchestrator/conversation-state.js';

test('50 cycles across independent agents reject stale events and require stable completion', () => {
  const monitor = new ConversationMonitor();
  for (let round = 0; round < 10; round++) {
    const cycles = Array.from({ length: 5 }, (_, i) => monitor.begin(`agent-${i}`));
    for (let i = 0; i < cycles.length; i++) {
      const id = `agent-${i}`;
      const cycle = cycles[i];
      assert.equal(monitor.advance(id, cycle, 'READY'), false);
      for (const state of ['SUBMITTED', 'WAITING_FOR_RESPONSE', 'WORKING', 'VERIFYING_COMPLETION', 'READY']) {
        assert.equal(monitor.advance(id, cycle, state), true);
      }
      assert.equal(monitor.advance(id, cycle, 'READY'), false);
      assert.equal(monitor.advance(id, 'stale', 'NEEDS_REVIEW'), false);
      assert.equal(monitor.snapshot()[id].completed, round + 1);
    }
  }
  assert.equal(Object.values(monitor.snapshot()).reduce((n, a) => n + a.completed, 0), 50);
});

test('unknown, blocked, and stopped cycles cannot become ready', () => {
  const monitor = new ConversationMonitor();
  for (const state of ['UNKNOWN', 'BLOCKED', 'NEEDS_REVIEW', 'STOPPED', 'DISCONNECTED', 'LOADING']) {
    const id = monitor.begin(state);
    assert.equal(monitor.advance(state, id, state), true);
    assert.equal(monitor.advance(state, id, 'READY'), false);
    assert.equal(monitor.snapshot()[state].completed, 0);
  }
});
