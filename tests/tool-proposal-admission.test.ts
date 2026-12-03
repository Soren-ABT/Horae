import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((e) => e.close()));
function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
const call = {
  name: 'project.read' as const,
  arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 },
};

describe('tool proposal admission at settled model result', () => {
  it('freezes one request identity per batch index against the exact settled source proposal', () => {
    const e = fixture();
    addBranchProject(e);
    e.start();
    const issued = e.issue();
    e.settle(issued, { ...proposal('tool'), tool: call, toolBatch: [call] });
    const operation = e.engine
      .view(e.taskId)
      .operations.find((o) => o.id === issued.execution!.operationId)!;
    const requests = e.store
      .recordsForTask<UserToolRequest>('user-tool-request', e.taskId)
      .sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0));
    expect(requests).toHaveLength(2);
    requests.forEach((request, batchIndex) => {
      expect(request).toMatchObject({
        id:
          'tool-' +
          createHash('sha256')
            .update(operation.id + ':' + batchIndex)
            .digest('hex'),
        batchIndex,
        sourceOperationId: operation.id,
        sourceTurnId: issued.turn!.id,
        sourceProposalHash: operation.artifactHash,
        state: 'QUEUED',
        attemptId: null,
        attempt: 0,
      });
    });
    expect(new Set(requests.map((r) => r.id)).size).toBe(2);
    expect(e.engine.view(e.taskId).budget.spent).toBe(10);
  });

  it('records a denied unbound project proposal without rolling back its settled model usage', () => {
    const e = fixture();
    e.start();
    const issued = e.issue();
    e.settle(issued, { ...proposal('tool'), tool: call });
    const request = e.store.recordsForTask<UserToolRequest>('user-tool-request', e.taskId)[0]!;
    expect(request).toMatchObject({
      state: 'FAILED',
      reason: 'TOOL_POLICY_DENIED',
      snapshotId: 'unbound',
      attemptId: null,
      attempt: 0,
    });
    expect(e.engine.view(e.taskId).operations).toEqual([
      expect.objectContaining({
        id: issued.execution!.operationId,
        status: 'SUCCEEDED',
        actualCost: 10,
      }),
    ]);
    expect(e.engine.view(e.taskId).budget.spent).toBe(10);
    expect(e.release().released).toBe(false);
  });
});
