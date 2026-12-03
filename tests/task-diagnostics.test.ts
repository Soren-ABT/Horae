import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TASK_DIAGNOSTICS_MAX_BYTES } from '../packages/contracts/src/task-diagnostics.js';
import { readTaskDiagnostics } from '../packages/kernel/src/task-diagnostics.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';

it('exports only bounded metadata from the selected task and time range', () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-task-diagnostic-'));
  const store = new Store(directory);
  const artifacts = new ArtifactStore(directory);
  const clock = vi.spyOn(Date, 'now');
  try {
    const secret = 'private-fixture-instruction-not-for-diagnostics';
    const from = '2025-01-02T00:00:00.000Z';
    const through = '2025-01-03T00:00:00.000Z';
    store.putRecord('task', 'selected-task', {
      id: 'selected-task',
      title: secret,
      mode: 'general',
      status: 'READY',
      revision: 1,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      ownerEpoch: 1,
      budgetLimit: 20,
      spent: 1,
      budgetUnit: 'fixture',
      createdAt: from,
      updatedAt: through,
    });
    const artifact = artifacts.put(secret);
    const operation = {
      id: 'op-public',
      taskId: 'selected-task',
      status: 'UNKNOWN',
      capability: 'model.generate',
      resourceKey: secret,
      arguments: { secret },
      reserve: 3,
      actualCost: null,
      effectOutcome: 'UNKNOWN',
      replayPolicy: 'NEVER',
      artifactHash: artifact.hash,
    };
    store.putRecord('operation', operation.id, operation);
    store.putRecord('operation', 'other-operation', {
      ...operation,
      id: 'other-operation',
      taskId: 'other-task',
    });
    store.putRecord('user-tool-request', 'result-1', {
      id: 'result-1',
      taskId: 'selected-task',
      sourceOperationId: operation.id,
      call: { name: 'workspace.read', arguments: { path: secret } },
      state: 'SUCCEEDED',
      resultStatus: 'SUCCEEDED',
      receiptArtifactHash: '1'.repeat(64),
      resultArtifactHash: artifact.hash,
    });
    clock.mockReturnValue(Date.parse(from) - 1);
    store.appendEvent({ taskId: 'selected-task', type: 'OutsideRange', payload: { secret } });
    clock.mockReturnValue(Date.parse(from));
    store.appendEvent({
      taskId: 'selected-task',
      type: 'OperationReleased',
      payload: { detail: { operationId: operation.id, secret } },
    });
    store.appendEvent({
      taskId: 'selected-task',
      type: 'UserToolReleased',
      payload: { detail: { requestId: 'result-1' } },
    });
    store.appendEvent({
      taskId: 'other-task',
      type: 'OtherTaskEvent',
      payload: { operationId: 'other-operation' },
    });
    const bundle = readTaskDiagnostics(store, artifacts, {
      taskId: 'selected-task',
      from,
      through,
    });
    expect(bundle).toMatchObject({
      version: 1,
      range: { from, through },
      budget: { limit: 20, spent: 1, reserved: 0, unknown: 3, available: 16 },
      operations: [{ id: 'op-public', artifact: { presence: 'present' } }],
      unresolved: [{ id: 'op-public', status: 'UNKNOWN' }],
      tools: [
        { id: 'result-1', receipt: { presence: 'missing' }, result: { presence: 'present' } },
      ],
    });
    expect(bundle.events.map((event) => event.type)).toEqual([
      'OperationReleased',
      'UserToolReleased',
    ]);
    expect(JSON.stringify(bundle)).not.toContain(secret);
    expect(() =>
      readTaskDiagnostics(store, artifacts, {
        taskId: 'selected-task',
        from: through,
        through: from,
      }),
    ).toThrow();
    for (let i = 0; i < 300; i++)
      store.appendEvent({ taskId: 'selected-task', type: 'Recorded', payload: { secret } });
    const bounded = readTaskDiagnostics(store, artifacts, { taskId: 'selected-task' });
    expect(bounded.events).toHaveLength(256);
    expect(bounded.truncated.events).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(TASK_DIAGNOSTICS_MAX_BYTES);
  } finally {
    clock.mockRestore();
    artifacts.close();
    store.close();
    const target = realpathSync(directory);
    if (
      dirname(target) !== realpathSync(tmpdir()) ||
      !basename(target).startsWith('horae-task-diagnostic-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
