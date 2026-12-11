import test from 'node:test';
import assert from 'node:assert/strict';
import { vpsSelect } from '../../tools/vps-runtime.mjs';

test('approved rollback selects an ancestor without invoking the forward-only command', async () => {
  const prior = 'a'.repeat(40);
  const current = 'b'.repeat(40);
  let head = current;
  let branch = 'main';
  let restarts = 0;
  const run = async (program, args) => {
    if (program === 'systemctl') {
      assert.deepEqual(args, ['restart', 'drvo-central.service']);
      restarts++;
      return { stdout: '' };
    }
    assert.equal(program, 'git');
    const command = args.slice(2);
    if (command[0] === 'status') return { stdout: '' };
    if (command[0] === 'rev-parse') return { stdout: head };
    if (command[0] === 'symbolic-ref') return { stdout: branch };
    if (command[0] === 'merge-base') assert.deepEqual(command, ['merge-base', '--is-ancestor', prior, current]);
    if (command[0] === 'checkout') {
      if (command[1] === '--detach') { head = command[2]; branch = ''; }
      else { assert.equal(command[1], 'main'); head = current; branch = 'main'; }
    }
    return { stdout: '' };
  };
  await assert.rejects(vpsSelect('/opt/drvo', prior, {
    rollback: true, exec: run, health: async () => { if (head === prior) throw new Error('unhealthy'); },
  }), /preceding checkout recovered/);
  assert.equal(head, current);
  assert.equal(branch, 'main');
  assert.equal(restarts, 2);
  await vpsSelect('/opt/drvo', prior, { rollback: true, exec: run, health: async () => {} });
  assert.equal(head, prior);
  assert.equal(branch, '');
});

test('forward deployment always uses the host updater even from a detached checkout', async () => {
  const before = 'a'.repeat(40), next = 'b'.repeat(40);
  for (const branch of ['main', null]) {
    let head = before, called = 0, healthChecks = 0;
    const exec = async (program, args) => {
      if (program === '/usr/local/sbin/drvo-update') {
        assert.deepEqual(args, [next]); called++; head = next; return { stdout: '' };
      }
      assert.equal(program, 'git');
      const cmd = args[2];
      if (cmd === 'status') return { stdout: '' };
      if (cmd === 'rev-parse') return { stdout: head };
      if (cmd === 'symbolic-ref') {
        if (!branch) throw new Error('detached');
        return { stdout: branch };
      }
      throw new Error('Unexpected direct deployment: ' + cmd);
    };
    assert.equal(await vpsSelect('/opt/drvo', next, { exec, health: async () => { healthChecks++; } }), before);
    assert.equal(called, 1); assert.equal(healthChecks, 2);
  }
});
test('forward updater failure does not fall back to unchecked checkout or restart', async () => {
  const before = 'a'.repeat(40), next = 'b'.repeat(40);
  let calls = 0;
  const exec = async (program, args) => {
    if (program === '/usr/local/sbin/drvo-update') { calls++; throw new Error('host-deploy-failed'); }
    assert.equal(program, 'git');
    if (args[2] === 'status') return { stdout: '' };
    if (args[2] === 'rev-parse') return { stdout: before };
    if (args[2] === 'symbolic-ref') throw new Error('detached');
    throw new Error('Unexpected direct deployment');
  };
  await assert.rejects(vpsSelect('/opt/drvo', next, { exec, health: async () => {} }), /host-deploy-failed/);
  assert.equal(calls, 1);
});
