import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { createDesktopController } from '../dist/packages/control/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import type { UserRunRecord, UserTaskView } from '../packages/contracts/src/user-task.js';

const open = (dataDir: string) =>
  createDesktopController({
    dataDir,
    daemonPath: resolve('dist/apps/daemon/src/main.js'),
    nodePath: process.execPath,
    backend: 'stdio',
  });

function queue(f: ReturnType<typeof branchFixture>, taskId: string) {
  const {
    run,
    view: { task },
  } = f.current(taskId);
  const submissionId = randomUUID();
  const submitted = f.engine.userSubmitMessage({
    taskId,
    submissionId,
    message: '稍后发送，退出时保留。',
    intent: 'QUEUE',
    expectedRunId: run!.id,
    expectedOwnerEpoch: task.ownerEpoch,
    expectedInputVersion: task.inputVersion,
    expectedAuthorizationVersion: task.authorizationVersion,
    expectedContractVersion: task.contractVersion,
  });
  expect(submitted.receipt.status).toBe('QUEUED');
  return { submissionId, inbox: f.store.getRecord('user-inbox', submissionId) };
}

it('disconnects without mutation and stops real daemon work without discarding staged user messages', async () => {
  const f = branchFixture();
  let controller: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const cases = ['idle', 'stopped-with-admission', 'paused-with-admission', 'active'] as const;
    const rows = cases.map((kind, index) => {
      const taskId = index ? randomUUID() : f.taskId;
      if (index) f.engine.userCreate(taskId, f.input);
      f.start(taskId);
      if (kind !== 'idle') f.issue(taskId);
      const run = f.current(taskId).run!;
      const queued = queue(f, taskId);
      const initial =
        kind === 'active'
          ? run
          : {
              ...run,
              state: kind === 'paused-with-admission' ? 'PAUSED' : 'STOPPED',
              reason: 'MODEL_REQUEST_REJECTED',
            };
      f.store.putRecord('user-run', run.id, initial);
      return { kind, taskId, runId: run.id, initial, ...queued };
    });
    f.store.releaseOwner(f.owner.id, f.owner.epoch);
    controller = await open(f.directory);
    const opened = rows.map((row) => f.store.getRecord<UserRunRecord>('user-run', row.runId));
    rows.forEach((row, index) => {
      if (row.kind !== 'active') expect(opened[index]).toEqual(row.initial);
    });
    expect(opened.at(-1)).toMatchObject({ state: 'PAUSED', reason: 'PROCESS_RESTART' });
    await controller.close();
    controller = undefined;
    for (const [i, row] of rows.entries()) {
      expect(f.store.getRecord('user-run', row.runId)).toEqual(opened[i]);
      expect(f.store.getRecord('user-inbox', row.submissionId)).toEqual(row.inbox);
    }
    controller = await open(f.directory);
    await controller.shutdown();
    controller = undefined;
    for (const [i, row] of rows.entries()) {
      expect(f.store.getRecord('user-inbox', row.submissionId)).toEqual(row.inbox);
      const run = f.store.getRecord<UserRunRecord>('user-run', row.runId);
      expect(run).toEqual(opened[i]);
    }
  } finally {
    await controller?.close();
    f.close();
  }
}, 30_000);

it('reports an unconfirmed dispatch without overwriting the prior failure or inbox', async () => {
  const f = branchFixture();
  let controller: Awaited<ReturnType<typeof open>> | undefined;
  try {
    f.start();
    const issued = f.issue().execution!;
    const {
      run,
      view: { task },
    } = f.current();
    const queued = queue(f, f.taskId);
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: task.ownerEpoch,
      operationId: issued.operationId,
    });
    const stopped = { ...run!, state: 'STOPPED', reason: 'MODEL_REQUEST_REJECTED' };
    f.store.putRecord('user-run', run!.id, stopped);
    f.store.releaseOwner(f.owner.id, f.owner.epoch);
    controller = await open(f.directory);
    await expect(controller.shutdown()).rejects.toThrow('STOP_UNCONFIRMED');
    expect(f.store.getRecord('user-run', run!.id)).toEqual(stopped);
    expect(f.store.getRecord('user-inbox', queued.submissionId)).toEqual(queued.inbox);
    expect(f.store.getRecord('operation', issued.operationId)).toMatchObject({ status: 'UNKNOWN' });
    expect(f.current().view.budget.unknown).toBeGreaterThan(0);
  } finally {
    await controller?.close();
    f.close();
  }
}, 30_000);

it('keeps a paused run while recording a late unknown model charge against the operation', () => {
  const f = branchFixture();
  try {
    f.start();
    const { operationId } = f.issue().execution!;
    const before = f.current();
    const identity = { taskId: f.taskId, operationId, ownerEpoch: before.view.task.ownerEpoch };
    f.engine.modelRelease({ ...identity, id: randomUUID() });
    const prior = { ...before.run!, state: 'PAUSED', reason: 'USER_PAUSED' };
    f.store.putRecord('user-run', prior.id, prior);
    const result = f.engine.modelUnknown({
      ...identity,
      id: randomUUID(),
      reasonCode: 'STREAM_RECOVERY_UNCONFIRMED',
    });
    expect(f.current().run).toEqual(prior);
    expect(result.task.stopReason).toBe('UNKNOWN_EFFECT_OR_BILL');
    expect(result.operations.find((op) => op.id === operationId)).toMatchObject({
      status: 'UNKNOWN',
      actualCost: null,
    });
    expect(result.budget.unknown).toBeGreaterThan(0);
  } finally {
    f.close();
  }
});

it('interrupts a current-owner run without rejecting a queued message', async () => {
  const f = branchFixture();
  f.store.releaseOwner(f.owner.id, f.owner.epoch);
  const client = await KernelClient.open(f.directory);
  try {
    const task = (await client.view(f.taskId)).task;
    const mutate = (method: string, input: unknown) =>
      client.request(method, { id: randomUUID(), hash: 'c'.repeat(64), input });
    await mutate('control.userStart', {
      taskId: f.taskId,
      expectedRevision: task.revision,
      maxSteps: 3,
    });
    const current = await client.request<UserTaskView>('control.userTask', { taskId: f.taskId });
    expect(current.run?.state).toBe('ACTIVE');
    await client.request('user.nextTurn', {
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: task.ownerEpoch,
      runId: current.run!.id,
    });
    const submissionId = randomUUID();
    await mutate('control.userSubmit', {
      taskId: f.taskId,
      submissionId,
      intent: 'QUEUE',
      message: '尚未发送',
      expectedRunId: current.run!.id,
      expectedOwnerEpoch: task.ownerEpoch,
      expectedInputVersion: task.inputVersion,
      expectedAuthorizationVersion: task.authorizationVersion,
      expectedContractVersion: task.contractVersion,
    });
    const queued = f.store.getRecord('user-inbox', submissionId);
    expect(queued).toMatchObject({ receipt: { status: 'QUEUED' } });
    const service = new DesktopService(client, f.directory, () => {});
    await service.stopActive();
    expect(f.store.getRecord('user-run', current.run!.id)).toMatchObject({
      state: 'STOPPED',
      reason: 'USER_INTERRUPTED',
    });
    expect(f.store.getRecord('user-inbox', submissionId)).toEqual(queued);
  } finally {
    await client.close();
    f.close();
  }
});
