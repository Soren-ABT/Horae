import { afterEach, describe, expect, it, vi } from 'vitest';
import { HoraeError, canonicalJson } from '../packages/contracts/src/index.js';
import type { ClusterScope, ClusterTurn } from '../packages/contracts/src/cluster.js';
import {
  ProjectToolReceiptSchema,
  type UserToolRequest,
} from '../packages/contracts/src/user-task.js';
import {
  prepareReleasedTool,
  settleReleasedTool,
  type ReleasedToolClient,
} from '../packages/kernel/src/released-tool.js';
import { recordScopedProjectRead } from '../packages/kernel/src/scoped-project-receipt.js';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((fixture) => fixture.close());
});

function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  addBranchProject(e);
  e.start();
  const turn = e.issue();
  e.settle(turn, {
    ...proposal('tool'),
    tool: {
      name: 'project.read',
      arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 },
    },
  });
  const issued = e.release();
  expect(issued.released).toBe(true);
  const client: ReleasedToolClient = {
    putArtifact: async (text) => e.artifacts.put(text),
    view: async (taskId) => e.engine.view(taskId),
    request: async <T>(method: string, input?: unknown) => {
      if (method !== 'user.toolResult') throw new Error('UNEXPECTED_SETTLEMENT_METHOD');
      return e.engine.userToolResult(input) as T;
    },
  };
  return { e, turn, issued, client };
}

describe('shared project read execution and proof', () => {
  it('rejects forged read text, missing evidence, false continuation or scan totals before settlement', async () => {
    const { e, issued, client } = fixture();
    const work = await prepareReleasedTool(client, e.directory, issued);
    const result = work.result as import('../packages/contracts/src/project.js').ProjectToolResult;
    if (result.payload.kind !== 'read') throw Error('Expected a read');
    expect(result.truncated).toBe(false);
    for (const forged of [
      { ...result, scannedBytes: 0 },
      { ...result, sourceRefs: [] },
      { ...result, truncated: true, nextOffsetBytes: 1 },
      { ...result, payload: { ...result.payload, text: 'x'.repeat(result.payload.bytesRead) } },
    ]) {
      await expect(settleReleasedTool(client, { ...work, result: forged })).rejects.toThrow(
        /differs from the snapshot/,
      );
      const budget = e.store.getRecord<{ scannedBytesReserved: number }>(
        'user-tool-budget',
        e.taskId,
      )!;
      expect(budget.scannedBytesReserved).toBe(issued.request!.scannedBytesReserved);
    }
    await settleReleasedTool(client, work);
    expect(e.current().toolRequests[0]!.state).toBe('SUCCEEDED');
  });

  it('settles an unreadable frozen source as an error with the original reserved scan debt', async () => {
    const { e, issued, client } = fixture();
    const descriptor = issued.descriptor!;
    if (!('summary' in descriptor)) throw new Error('PROJECT_DESCRIPTOR_REQUIRED');
    const manifest = JSON.parse(e.artifacts.read(descriptor.summary.manifestHash).toString('utf8'));
    unlinkSync(e.artifacts.pathFor(manifest.entries[0].artifactHash));
    const work = await prepareReleasedTool(client, e.directory, issued);
    expect(work.result).toMatchObject({
      status: 'ERROR',
      sourceRefs: [],
      scannedBytes: issued.request!.scannedBytesReserved,
      payload: { kind: 'error', code: 'SNAPSHOT_ERROR' },
    });
    await settleReleasedTool(client, work);
    const request = e.store.getRecord<UserToolRequest>('user-tool-request', issued.request!.id)!;
    expect(request.state).toBe('FAILED');
    expect(request.attemptId).toBe(descriptor.attemptId);
    const budget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
    expect(budget.scannedBytesUsed).toBe(issued.request!.scannedBytesReserved);
    expect(budget.scannedBytesReserved).toBe(0);
  });

  it('retains the actor-issued identity, result bytes and v1 proof across root and scoped adapters', async () => {
    const { e, turn, issued, client } = fixture();
    const work = await prepareReleasedTool(client, e.directory, issued);
    const before = e.store.getRecord('user-tool-budget', e.taskId);
    await settleReleasedTool(client, work);
    const root = e.store.getRecord<UserToolRequest>('user-tool-request', issued.request!.id)!;
    expect(root.state).toBe('SUCCEEDED');
    expect(root.attemptId).toBe(issued.descriptor!.attemptId);
    expect(root.resultArtifactHash).toBe(e.artifacts.put(canonicalJson(work.result)).hash);
    const rootProof = ProjectToolReceiptSchema.parse(
      JSON.parse(e.artifacts.read(root.receiptArtifactHash!).toString('utf8')),
    );
    const scope = { id: 'worker', planId: 'plan', epoch: 3 } as ClusterScope;
    const scopeTurn = {
      id: 'worker-turn',
      ordinal: 1,
      operationId: turn.execution!.operationId,
    } as ClusterTurn;
    const currentBudget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
    const proof = e.store.transaction(() =>
      recordScopedProjectRead(
        e.store,
        e.artifacts,
        e.engine.view(e.taskId).task,
        scope,
        scopeTurn,
        'worker-read',
        root.sourceProposalHash,
        root.call,
        work.result,
        currentBudget,
      ),
    );
    const worker = e.store.getRecord<UserToolRequest>('user-tool-request', 'worker-read')!;
    const workerProof = ProjectToolReceiptSchema.parse(
      JSON.parse(e.artifacts.read(proof.receiptArtifactHash).toString('utf8')),
    );
    expect(workerProof).toEqual({
      ...rootProof,
      requestId: worker.id,
      attemptId: worker.attemptId,
    });
    expect(e.store.getRecord('cluster-tool-scope', worker.id)).toEqual({
      scopeId: 'worker',
      scopeEpoch: 3,
      planId: 'plan',
    });
    // The scoped proof adapter leaves quota and scope admission to its caller.
    expect(e.store.getRecord('user-tool-budget', e.taskId)).toEqual(currentBudget);
    expect(currentBudget).not.toEqual(before);
    expect(
      e.store
        .events(e.taskId)
        .slice(-2)
        .map((event) => event.type),
    ).toEqual(['UserToolReleased', 'UserToolResultRecorded']);
  });

  it('archives a released read after revocation without advancing current input or returning its scan debt', async () => {
    const { e, issued, client } = fixture();
    const work = await prepareReleasedTool(client, e.directory, issued);
    const before = e.engine.view(e.taskId);
    e.engine.userRevokeProject({
      taskId: e.taskId,
      expectedRevision: before.task.revision,
      expectedAuthorizationVersion: before.task.authorizationVersion,
    });
    await settleReleasedTool(client, work);
    const request = e.store.getRecord<UserToolRequest>('user-tool-request', issued.request!.id)!;
    expect(request.state).toBe('STALE');
    expect(request.reason).toBe('HISTORICAL_TOOL_RESULT');
    expect(e.current().toolRequests[0]!.historical).toBe(true);
    expect(request.resultArtifactHash).toBeTruthy();
    expect(e.engine.view(e.taskId).task.inputVersion).toBeGreaterThan(before.task.inputVersion);
    expect(e.current().state.candidate).toBeNull();
    const budget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
    expect(budget.scannedBytesUsed).toBeGreaterThan(0);
    expect(budget.scannedBytesReserved).toBe(0);
  });

  it('retries only settlement after a stale owner, keeping one result/receipt pair and the released attempt', async () => {
    const { e, issued, client } = fixture();
    const work = await prepareReleasedTool(client, e.directory, issued);
    const calls: unknown[] = [];
    const writes: string[] = [];
    const port: ReleasedToolClient = {
      ...client,
      putArtifact: async (text) => {
        writes.push(text);
        return client.putArtifact(text);
      },
      request: async <T>(method: string, input?: unknown) => {
        calls.push(input);
        if (calls.length === 1) throw new HoraeError('STALE_OWNER', 'Changed before settlement');
        return client.request<T>(method, input);
      },
    };
    await settleReleasedTool(port, work);
    expect(writes).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ ...(calls[0] as object), id: expect.any(String) });
    const request = e.store.getRecord<UserToolRequest>('user-tool-request', issued.request!.id)!;
    expect(request.attemptId).toBe(issued.descriptor!.attemptId);
    expect(request.attempt).toBe(1);
  });

  it('rolls back a scoped proof, identity mapping and first event when the second event fails', async () => {
    const { e, turn, issued, client } = fixture();
    const work = await prepareReleasedTool(client, e.directory, issued);
    const events = e.store.events(e.taskId);
    const budget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
    const append = e.store.appendEvent.bind(e.store);
    vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'UserToolResultRecorded') throw new Error('SCOPED_RESULT_EVENT_FAILED');
      return append(event);
    });
    expect(() =>
      e.store.transaction(() =>
        recordScopedProjectRead(
          e.store,
          e.artifacts,
          e.engine.view(e.taskId).task,
          { id: 'worker', planId: 'plan', epoch: 3 } as ClusterScope,
          {
            id: 'worker-turn',
            ordinal: 1,
            operationId: turn.execution!.operationId,
          } as ClusterTurn,
          'failed-worker-read',
          issued.request!.sourceProposalHash,
          issued.request!.call,
          work.result,
          budget,
        ),
      ),
    ).toThrow('SCOPED_RESULT_EVENT_FAILED');
    expect(e.store.getRecord('user-tool-request', 'failed-worker-read')).toBeUndefined();
    expect(e.store.getRecord('cluster-tool-scope', 'failed-worker-read')).toBeUndefined();
    expect(e.store.events(e.taskId)).toEqual(events);
    expect(e.store.getRecord('user-tool-budget', e.taskId)).toEqual(budget);
  });
});
import { unlinkSync } from 'node:fs';
