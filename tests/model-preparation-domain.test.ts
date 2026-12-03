import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { taskPacks } from '../packages/verification/src/index.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));
function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
function prepareInput(e: ReturnType<typeof branchFixture>, taskId: string) {
  const task = e.engine.view(taskId).task;
  const binding = e.current().root.modelBinding;
  const turnKey = 'initial';
  const operationId =
    'model-' +
    createHash('sha256')
      .update(
        canonicalJson({
          taskId,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          turnKey,
        }),
      )
      .digest('hex');
  const request = e.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'model-text-request',
      taskId,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      logicalTurnId: turnKey,
      connectionId: binding.connectionId,
      connectionRevision: binding.connectionRevision,
      priceProfileHash: binding.priceProfileHash,
      request: { prompt: 'Return one finite certificate.', maxOutputTokens: 100 },
    }),
  );
  return {
    id: randomUUID(),
    taskId,
    ownerEpoch: task.ownerEpoch,
    expectedRevision: task.revision,
    operationId,
    turnKey,
    connectionId: binding.connectionId,
    connectionRevision: binding.connectionRevision,
    requestArtifactHash: request.hash,
    priceProfile: e.input.priceProfile,
    expectedPriceProfileHash: estimateReservation(e.input.priceProfile).profileHash,
    maxOutputTokens: 100,
  };
}
describe('model preparation user-turn authority boundary', () => {
  it('admits a generic model task without user-root and preserves stable preparation/release identity', () => {
    const e = fixture(),
      taskId = randomUUID();
    e.engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.create',
      payload: {
        taskId,
        title: 'Generic bounded model task',
        mode: 'reasoning',
        budgetLimit: 500,
        budgetUnit: 'microUSD',
        criteria: taskPacks.reasoning.criteria,
        allowedCapabilities: ['model.generate'],
        modelBinding: e.current().root.modelBinding,
      },
    });
    expect(e.store.getRecord('user-root', taskId)).toBeUndefined();
    const input = prepareInput(e, taskId);
    const first = e.engine.modelPrepare(input);
    expect(first.execution?.operationId).toBe(input.operationId);
    expect(first.view.budget.reserved).toBe(10);
    expect(e.engine.modelPrepare(input)).toEqual(first);
    const second = e.engine.modelPrepare({
      ...input,
      id: randomUUID(),
      expectedRevision: first.view.task.revision,
    });
    expect(second.view.operations).toHaveLength(1);
    const release = {
      id: randomUUID(),
      taskId,
      operationId: input.operationId,
      ownerEpoch: first.view.task.ownerEpoch,
    };
    expect(e.engine.modelRelease(release).released).toBe(true);
    expect(e.engine.modelRelease(release).released).toBe(false);
    expect(e.engine.view(taskId).budget).toMatchObject({ spent: 0, reserved: 10, unknown: 0 });
  });
  it('continues to require an actor-issued frozen turn for a user-root model task', () => {
    const e = fixture();
    const input = prepareInput(e, e.taskId);
    expect(() => e.engine.modelPrepare(input)).toThrow(
      'User operations require an actor-issued frozen context turn',
    );
    expect(e.engine.view(e.taskId).operations).toHaveLength(0);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
  });
});
