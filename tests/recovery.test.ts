import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonProcess, createTask, effectFiles } from '../scripts/crash-demo.mjs';

const directories: string[] = [];
const daemons: InstanceType<typeof DaemonProcess>[] = [];
function directory(): string {
  const result = mkdtempSync(join(tmpdir(), 'horae-recovery-test-'));
  directories.push(result);
  return result;
}
function start(dataDir: string): InstanceType<typeof DaemonProcess> {
  const daemon = new DaemonProcess(dataDir, 1000);
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.kill()));
  for (const path of directories.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-recovery-test-')
    ) {
      throw new Error('Refusing to remove a directory outside this test fixture');
    }
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('real daemon process crash and durable recovery', () => {
  it('does not treat a missing external service namespace as proof of no effect', async () => {
    const dataDir = directory();
    const taskId = randomUUID();
    const first = start(dataDir);
    await first.ready();
    await createTask(first, taskId);
    const interrupted = first
      .request('runFixture', { taskId, pauseAt: 'after-effect' })
      .catch((error: Error) => error);
    await first.waitFor((message: { event?: string }) => message.event === 'barrier');
    await first.kill();
    await interrupted;
    renameSync(join(dataDir, 'fixture-effects'), join(dataDir, 'original-service'));
    await delay(1150);
    const second = start(dataDir);
    await second.ready();
    await expect(second.request('runFixture', { taskId })).rejects.toThrow(
      'ENVIRONMENT_UNAVAILABLE',
    );
    const blocked = await second.request('view', taskId);
    expect(blocked.operations).toHaveLength(1);
    expect(blocked.operations[0].status).toBe('UNKNOWN');
    expect(blocked.budget.unknown).toBe(2);
    renameSync(join(dataDir, 'original-service'), join(dataDir, 'fixture-effects'));
    expect((await second.request('runFixture', { taskId })).task.status).toBe('ACCEPTED');
  });
  it.each(['after-admission', 'after-effect'] as const)(
    'recovers at %s without duplicating operation, effect, or cost',
    async (phase) => {
      const dataDir = directory();
      const taskId = randomUUID();
      const first = start(dataDir);
      await first.ready();
      const created = await createTask(first, taskId);
      const frontier = {
        summary: 'Durable intent before the process fails',
        nextSteps: ['Finish the already admitted operation'],
        unresolved: created.task.criteria.map((criterion: { id: string }) => criterion.id),
      };
      await first.command('task.checkpoint', {
        taskId,
        ownerEpoch: created.task.ownerEpoch,
        expectedRevision: created.task.revision,
        frontier,
      });
      const interrupted = first
        .request('runFixture', { taskId, pauseAt: phase })
        .catch((error: Error) => error);
      const barrier = await first.waitFor(
        (message: { event?: string; phase?: string }) =>
          message.event === 'barrier' && message.phase === phase,
      );
      const effectsBeforeKill = effectFiles(dataDir);
      expect(effectsBeforeKill).toEqual(
        phase === 'after-effect' ? [`${barrier.operationId}.json`] : [],
      );
      const originalReceipt =
        phase === 'after-effect'
          ? readFileSync(join(dataDir, 'fixture-effects', `${barrier.operationId}.json`), 'utf8')
          : undefined;
      await first.kill();
      expect(await interrupted).toBeInstanceOf(Error);
      await delay(1150);

      const restarted = start(dataDir);
      await restarted.ready();
      const persisted = await restarted.request('view', taskId);
      expect(persisted.task.frontier).toEqual(frontier);
      expect(persisted.task.budgetLimit).toBe(20);
      expect(persisted.budget).toEqual({
        limit: 20,
        spent: 0,
        reserved: 2,
        unknown: 0,
        available: 18,
      });
      expect(persisted.operations).toHaveLength(1);
      expect(persisted.operations[0]).toMatchObject({
        id: barrier.operationId,
        actualCost: null,
        status: phase === 'after-effect' ? 'DISPATCHED' : 'ADMITTED',
      });

      const recovered = await restarted.request('runFixture', { taskId });
      expect(recovered.task.status).toBe('ACCEPTED');
      expect(recovered.task.ownerEpoch).toBeGreaterThan(persisted.task.ownerEpoch);
      expect(recovered.operations).toHaveLength(1);
      expect(recovered.operations[0]).toMatchObject({
        id: barrier.operationId,
        status: 'SUCCEEDED',
        actualCost: 1,
      });
      expect(recovered.budget).toEqual({
        limit: 20,
        spent: 1,
        reserved: 0,
        unknown: 0,
        available: 19,
      });
      expect(effectFiles(dataDir)).toEqual([`${barrier.operationId}.json`]);
      if (originalReceipt)
        expect(
          readFileSync(join(dataDir, 'fixture-effects', `${barrier.operationId}.json`), 'utf8'),
        ).toBe(originalReceipt);
      const events = await restarted.request('events', taskId);
      expect(
        events.filter((event: { type: string }) => event.type === 'OperationAdmitted'),
      ).toHaveLength(1);
      expect(
        events.filter((event: { type: string }) => event.type === 'OperationReleased'),
      ).toHaveLength(1);
      expect(
        events.filter((event: { type: string }) => event.type === 'OperationSettled'),
      ).toHaveLength(1);
      expect(await restarted.request('runFixture', { taskId })).toEqual(recovered);
      await restarted.close();
    },
  );

  it('rejects a competing daemon while the current owner maintains its lease', async () => {
    const dataDir = directory();
    const active = start(dataDir);
    await active.ready();
    const rival = start(dataDir);
    await expect(rival.ready()).rejects.toThrow();
    const rivalExit = await rival.closed;
    expect(rivalExit.code).not.toBe(0);
    expect(rival.messages.some((message: { event?: string }) => message.event === 'ready')).toBe(
      false,
    );
    const original = await createTask(active, randomUUID(), 'general');
    expect(original.task.status).toBe('READY');
    await active.close();
  });

  it('keeps a NEVER-replay unknown effect blocked and preserves its reserved cost', async () => {
    const dataDir = directory();
    const taskId = randomUUID();
    const operationId = randomUUID();
    const first = start(dataDir);
    await first.ready();
    let view = await createTask(first, taskId);
    view = await first.command('operation.admit', {
      taskId,
      ownerEpoch: view.task.ownerEpoch,
      expectedRevision: view.task.revision,
      operationId,
      capability: 'fixture.produce',
      resourceKey: `fixture:${taskId}`,
      reserve: 2,
      arguments: { mode: 'coding' },
      replayPolicy: 'NEVER',
    });
    await first.command('operation.dispatch', {
      taskId,
      ownerEpoch: view.task.ownerEpoch,
      operationId,
    });
    await first.kill();
    await delay(1150);
    const restarted = start(dataDir);
    await restarted.ready();
    const result = await restarted.request('runFixture', { taskId });
    expect(result.task.status).toBe('BLOCKED');
    expect(result.task.stopReason).toBe('UNKNOWN_EFFECT');
    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]).toMatchObject({
      id: operationId,
      status: 'UNKNOWN',
      actualCost: null,
    });
    expect(result.budget).toEqual({ limit: 20, spent: 0, reserved: 0, unknown: 2, available: 18 });
    expect(effectFiles(dataDir)).toEqual([]);
    const retry = await restarted.request('runFixture', { taskId });
    expect(retry.operations).toEqual(result.operations);
    expect(retry.budget).toEqual(result.budget);
    await restarted.close();
  });
});
