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
