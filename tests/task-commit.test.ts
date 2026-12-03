import { afterEach, describe, expect, it, vi } from 'vitest';
import { commitTask, type TaskCommitPorts } from '../packages/kernel/src/task-commit.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
});
function setup() {
  const fixture = branchFixture();
  fixtures.push(fixture);
  return fixture;
}

describe('synchronous task commit boundary', () => {
  it('keeps pre-revision collaborators and post-event observers in their original order', () => {
    const { store, engine, taskId } = setup();
    const task = engine.view(taskId).task;
    const revision = task.revision;
    const seen: Array<[string, number]> = [];
    const names: Array<keyof TaskCommitPorts> = [
      'subagents',
      'context',
      'authorizationChanged',
      'cluster',
      'reasoning',
      'cancelledInbox',
      'collaboration',
      'runtime',
      'evaluation',
    ];
    const ports = Object.fromEntries(
      names.map((name) => [
        name,
        () => {
          seen.push([name, task.revision]);
        },
      ]),
    ) as unknown as TaskCommitPorts;
    store.transaction(() => {
      task.status = 'CANCELLED';
      commitTask(store, ports, task, 'UserWorkspaceRevoked', { fixture: true });
    });
    expect(seen).toEqual(names.map((name, index) => [name, index < 7 ? revision : revision + 1]));
    expect(store.events(taskId).at(-1)!.payload).toMatchObject({
      revision: revision + 1,
      detail: { fixture: true },
    });
  });

  it('rolls back state, budget, events and receipt together, then retries the same command identity', () => {
    const f = setup();
    f.start();
    f.issue();
    const before = () => ({
      records: f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
      receipts: f.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
      events: f.store.events(),
    });
    const baseline = before();
    const task = f.engine.view(f.taskId).task;
    const command = {
      id: 'commit-failure-retry',
      protocolVersion: 1,
      type: 'task.cancel',
      payload: { taskId: task.id, ownerEpoch: task.ownerEpoch, expectedRevision: task.revision },
    };
    const append = vi.spyOn(f.store, 'appendEvent').mockImplementation(() => {
      throw new Error('injected event failure');
    });
    expect(() => f.engine.command(command)).toThrow('injected event failure');
    append.mockRestore();
    expect(before()).toEqual(baseline);
    const cancelled = f.engine.command(command);
    expect(cancelled.task.status).toBe('CANCELLED');
    const committed = before();
    expect(f.engine.command(command)).toEqual(cancelled);
    expect(before()).toEqual(committed);
  });

  it('rolls back a failure after the event has been appended', () => {
    const { store, engine, taskId } = setup();
    const task = engine.view(taskId).task;
    const baseline = store.events(taskId);
    const ports: TaskCommitPorts = {
      subagents() {},
      context() {},
      authorizationChanged() {},
      cluster() {},
      reasoning() {},
      cancelledInbox() {},
      collaboration() {},
      runtime() {},
      evaluation() {
        throw new Error('injected observer failure');
      },
    };
    expect(() =>
      store.transaction(() => commitTask(store, ports, { ...task }, 'Fixture', {})),
    ).toThrow('injected observer failure');
    expect(engine.view(taskId).task).toEqual(task);
    expect(store.events(taskId)).toEqual(baseline);
  });
});
