import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { KernelClient, command } from '../dist/packages/kernel/src/index.js';
import { createFixtureTask } from '../dist/packages/kernel/src/fixture-runner.js';

describe('accounting across generated operation histories', () => {
  it('conserves actual, reserved, unknown and available without granting fresh budget', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-budget-'));
    const client = await KernelClient.open(directory);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              reserve: fc.integer({ min: 1, max: 10 }),
              outcome: fc.constantFrom('known', 'unknown', 'unreleased'),
            }),
            { minLength: 1, maxLength: 15 },
          ),
          async (history) => {
            let view = await createFixtureTask(client, 'general');
            for (const [index, step] of history.entries()) {
              const operationId = `${view.task.id}-operation-${index}`;
              view = await client.command(
                command('operation.admit', {
                  taskId: view.task.id,
                  ownerEpoch: view.task.ownerEpoch,
                  expectedRevision: view.task.revision,
                  operationId,
                  capability: 'fixture.produce',
                  resourceKey: operationId,
                  reserve: step.reserve,
                  arguments: {},
                  replayPolicy: 'NEVER',
                }),
              );
              if (
                view.operations.some((op) => op.id === operationId) &&
                step.outcome !== 'unreleased'
              ) {
                view = await client.command(
                  command('operation.dispatch', {
                    taskId: view.task.id,
                    ownerEpoch: view.task.ownerEpoch,
                    operationId,
                  }),
                );
                view = await client.command(
                  command('operation.settle', {
                    taskId: view.task.id,
                    ownerEpoch: view.task.ownerEpoch,
                    operationId,
                    outcome: step.outcome === 'known' ? 'SUCCEEDED' : 'UNKNOWN',
                    actualCost: step.outcome === 'known' ? Math.floor(step.reserve / 2) : null,
                  }),
                );
              }
              const b = view.budget;
              expect(b.spent + b.reserved + b.unknown + b.available).toBe(20);
              expect(b.available).toBeGreaterThanOrEqual(0);
              expect(view.task.spent).toBe(
                view.operations.reduce((sum, op) => sum + (op.actualCost ?? 0), 0),
              );
            }
            const before = view.budget;
            view = await client.command(command('task.claim', { taskId: view.task.id }));
            expect(view.budget).toEqual(before);
          },
        ),
        { numRuns: 15, seed: 20261031 },
      );
    } finally {
      await client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
