import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function fixture(tasks, failure = null) {
  const plan = { status: 'approved', tasks: [], milestones: [] };
  const scalar = () => null;
  const taskWrites = [];
  const db = {
    T: { big: scalar, str: scalar },
    async inTx(pool, fn) {
      assert.equal(pool, plan);
      const tx = structuredClone(plan);
      const result = await fn(tx);
      Object.assign(plan, tx);
      return result;
    },
    async q(tx, sql, args) {
      assert.notEqual(tx, plan, 'SQL must use the same transaction, never the pool');
      if (sql.includes('SELECT PlanId')) return [{
        status: tx.status, projectId: 'project1',
        planJson: JSON.stringify({ milestones: [{ title: 'Release' }], tasks }),
      }];
      if (sql.includes('UPDATE ai.Plans')) {
        tx.status = 'applied';
        return [{ PlanId: 1 }];
      }
      if (sql.includes('SELECT TOP 1 MilestoneId')) return [{ MilestoneId: 1 }];
      if (sql.includes('UPDATE work.Tasks')) {
        tx.tasks.find((task) => task.id === args.t[1]).planId = args.pl[1];
        return [];
      }
      throw Error('Unexpected SQL');
    },
  };
  class Bad extends Error {}
  const modules = {
    './db': db,
    './manage': { Bad, async upsertMilestone(tx, item) { tx.milestones.push(item.title); } },
    './tasks': {
      async saveTaskInTx(tx, b) {
        assert.notEqual(tx, plan);
        taskWrites.push(b.title);
        if (b.title === failure) throw Error('task-write-failed');
        const id = String(tx.tasks.length + 1);
        tx.tasks.push({ id, title: b.title, dependsOn: [...b.dependsOn] });
        return { taskId: id };
      },
    },
    './collab': {},
  };
  const exports = {};
  runInNewContext(readFileSync(new URL('../../backend/dist/ai.js', import.meta.url), 'utf8'),
    { exports, require(name) { assert.ok(modules[name], name); return modules[name]; } });
  return { plan, taskWrites, apply: () => exports.planApply(plan, { planId: 1 }) };
}

test('approved plan application preserves dependency order and commits the entire plan', async () => {
  const { plan, taskWrites, apply } = fixture([
    { key: 'b', title: 'Second', dependsOn: ['a'] }, { key: 'a', title: 'First', dependsOn: [] },
  ]);
  assert.equal((await apply()).created, 2);
  assert.deepEqual(taskWrites, ['First', 'Second']);
  assert.equal(plan.status, 'applied');
  assert.deepEqual(plan.tasks.map((task) => task.planId), [1, 1]);
  assert.deepEqual(plan.tasks[1].dependsOn, ['1']);
});

test('failed task or unresolved prerequisite leaves the approved plan intact', async () => {
  for (const [tasks, failure, error] of [
    [[{ key: 'a', title: 'First', dependsOn: [] }, { key: 'b', title: 'Second', dependsOn: ['a'] }], 'Second', /task-write-failed/],
    [[{ key: 'a', title: 'First', dependsOn: [] }, { key: 'b', title: 'Second', dependsOn: ['absent'] }], null, /plan-dependency-unresolved/],
  ]) {
    const { plan, apply } = fixture(tasks, failure);
    await assert.rejects(apply(), error);
    assert.deepEqual(plan, { status: 'approved', tasks: [], milestones: [] });
  }
});
