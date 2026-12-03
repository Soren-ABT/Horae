import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDesktopController,
  type DesktopController,
} from '../dist/packages/control/src/index.js';
import { KernelClient, command } from '../dist/packages/kernel/src/index.js';
import { createFixtureTask } from '../dist/packages/kernel/src/fixture-runner.js';

const directories: string[] = [];
const controllers: DesktopController[] = [];
const kernels: KernelClient[] = [];
function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'horae-stdio-stop-'));
  directories.push(path);
  return path;
}
async function connect(dataDir: string) {
  const controller = await createDesktopController({
    dataDir,
    nodePath: process.execPath,
    daemonPath: resolve('dist/apps/daemon/src/main.js'),
    backend: 'stdio',
  });
  controllers.push(controller);
  return controller;
}
afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close();
  for (const kernel of kernels.splice(0)) await kernel.close();
  for (const path of directories.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-stdio-stop-')
    )
      throw new Error('Unsafe cleanup target');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('explicit stdio shutdown', () => {
  it('cancels a READY task, confirms stop, and releases the daemon owner', async () => {
    const dataDir = directory();
    const controller = await connect(dataDir);
    const created = await controller.createTask({ mode: 'general', budgetLimit: 20 });
    expect(created.task.status).toBe('READY');
    await controller.shutdown();
    await expect(controller.getSnapshot()).rejects.toThrow();
    const kernel = await KernelClient.open(dataDir);
    kernels.push(kernel);
    const view = await kernel.view(created.task.id);
    expect(view.task.status).toBe('CANCELLED');
    expect(view.budget.spent).toBe(0);
    expect(view.budget.unknown).toBe(0);
  });

  it('keeps the daemon queryable and retains obligations when stop cannot be confirmed', async () => {
    const dataDir = directory();
    const seed = await KernelClient.open(dataDir);
    kernels.push(seed);
    let view = await createFixtureTask(seed, 'general');
    const operationId = randomUUID();
    const taskId = view.task.id;
    view = await seed.command(
      command('operation.admit', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        expectedRevision: view.task.revision,
        operationId,
        capability: 'fixture.produce',
        resourceKey: 'unknown-external-effect',
        reserve: 2,
        arguments: {},
        replayPolicy: 'NEVER',
      }),
    );
    view = await seed.command(
      command('operation.dispatch', { taskId, ownerEpoch: view.task.ownerEpoch, operationId }),
    );
    await seed.command(
      command('operation.settle', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        operationId,
        outcome: 'UNKNOWN',
        actualCost: null,
      }),
    );
    await seed.close();
    const controller = await connect(dataDir);
    await expect(controller.shutdown()).rejects.toThrow('STOP_UNCONFIRMED');
    const snapshot = await controller.getSnapshot();
    const task = snapshot.tasks.find((entry) => entry.task.id === taskId)!;
    expect(task.task.status).toBe('CANCELLED');
    expect(task.operations.find((operation) => operation.id === operationId)?.status).toBe(
      'UNKNOWN',
    );
    expect(task.budget.unknown).toBe(2);
    await expect(KernelClient.open(dataDir)).rejects.toThrow('OWNER_BUSY');
    // Ordinary disconnect remains available; it saves state without claiming stop succeeded.
    await controller.close();
    const recovered = await KernelClient.open(dataDir);
    kernels.push(recovered);
    expect((await recovered.view(taskId)).budget.unknown).toBe(2);
  });
});
