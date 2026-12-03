import { afterEach, expect, it, vi } from 'vitest';
import type { Operation } from '../packages/contracts/src/index.js';
import type { ModelResultFacts } from '../packages/kernel/src/engine.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

it('reuses a complete cost-bound observation only inside one synchronous user read and recomputes on the next read', () => {
  const f = branchFixture();
  fixtures.push(f);
  f.start();
  const issued = f.issue();
  f.settle(issued, {
    version: 1,
    kind: 'candidate',
    message: 'A completed fixture answer.',
    frontier: { summary: 'Complete', nextSteps: [], unresolved: [] },
  });
  const scope = f.engine as unknown as { costBoundViolated(taskId: string): boolean };
  const observations = vi.spyOn(scope, 'costBoundViolated');
  const read = () => {
    observations.mockClear();
    const value = f.engine.userGet({ taskId: f.taskId })!;
    expect(observations).toHaveBeenCalledTimes(1);
    return value;
  };
  expect(read().allowedActions).toMatchObject({
    start: true,
    migrate: true,
    configureCollaboration: true,
  });
  const operation = f.store.getRecord<Operation>('operation', issued.execution!.operationId)!;
  // Trusted fault injection: a task total alone must never hide an individual reservation violation.
  f.store.putRecord('operation', operation.id, { ...operation, actualCost: operation.reserve + 1 });
  expect(read().allowedActions).toMatchObject({
    start: false,
    migrate: false,
    configureCollaboration: false,
  });
  f.store.putRecord('operation', operation.id, operation);
  const facts = f.store.getRecord<ModelResultFacts>('model-result', operation.id)!;
  expect(facts.billing.status).toBe('KNOWN');
  f.store.putRecord('model-result', operation.id, {
    ...facts,
    billing: { ...facts.billing, exceedsDeclaredTokenCeiling: true },
  });
  expect(read().allowedActions).toMatchObject({
    start: false,
    migrate: false,
    configureCollaboration: false,
  });
  f.store.putRecord('model-result', operation.id, facts);
  expect(read().allowedActions).toMatchObject({
    start: true,
    migrate: true,
    configureCollaboration: true,
  });
  f.store.putRecord('operation', operation.id, {
    ...operation,
    status: 'UNKNOWN',
    actualCost: null,
  });
  const unknown = read();
  expect(unknown.allowedActions).toMatchObject({
    start: false,
    migrate: false,
    configureCollaboration: false,
  });
  expect(unknown.view.operations.find((value) => value.id === operation.id)?.status).toBe(
    'UNKNOWN',
  );
});
