import { describe, expect, it } from 'vitest';
import { HoraeError } from '../packages/contracts/src/index.js';
import type { UserToolBatchMember, UserToolRequest } from '../packages/contracts/src/user-task.js';
import {
  TOOL_BATCH_LIMITS,
  runToolBatch,
  toolBatchLane,
  toolBatchMember,
  toolBatchSerialKey,
  type ToolBatchOutcome,
} from '../packages/kernel/src/tool-batch.js';
import { toolDefinition } from '../packages/kernel/src/tool-registry.js';
import { failedToolResult } from '../packages/kernel/src/released-tool.js';

/**
 * H-02 acceptance, one test per promise the card makes:
 *
 * - four reads of one batch share one lane and actually overlap;
 * - an effect in the batch is never overtaken by a later read;
 * - a failing or late call never discards a sibling's result;
 * - settlements happen in recorded order, not completion order.
 *
 * The actor stays a single writer: a lane is a *plan* over recorded requests,
 * and each release is still its own transaction.
 */

let sequence = 0;
function request(name: string, extra: Record<string, unknown> = {}): UserToolRequest {
  const batchIndex = (extra.batchIndex as number | undefined) ?? sequence++;
  return {
    id: `request-${batchIndex}-${sequence}`,
    taskId: 'task',
    sourceTurnId: 'turn-1',
    sourceOperationId: 'operation-1',
    sourceProposalHash: 'a'.repeat(64),
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    snapshotId: 'snapshot',
    manifestHash: 'b'.repeat(64),
    capabilityManifestHash: 'c'.repeat(64),
    batchIndex,
    call:
      name === 'workspace.edit'
        ? {
            name,
            arguments: {
              expectedRevisionHash: 'd'.repeat(64),
              edits: [{ path: 'src/main.ts', op: 'write', content: 'x' }],
            },
          }
        : name === 'workspace.run'
          ? {
              name,
              arguments: {
                expectedRevisionHash: 'd'.repeat(64),
                command: 'node',
                args: ['--version'],
                timeoutMs: 1000,
              },
            }
          : name === 'objects.read'
            ? {
                name,
                arguments: {
                  objectId: 'object',
                  version: 'e'.repeat(64),
                  offsetBytes: 0,
                  maxBytes: 1024,
                },
              }
            : { name, arguments: { path: 'src/main.ts', offsetBytes: 0, maxBytes: 1024 } },
    argsHash: 'f'.repeat(64),
    state: 'QUEUED',
    reason: null,
    attemptId: null,
    attempt: 0,
    resultBytesReserved: 0,
    scannedBytesReserved: 0,
    resultArtifactHash: null,
    receiptArtifactHash: null,
    resultStatus: null,
    consumedByTurn: null,
    ...(name.startsWith('workspace.')
      ? { workspaceId: 'workspace', revisionHash: 'd'.repeat(64) }
      : {}),
    ...extra,
  } as unknown as UserToolRequest;
}

function batch(names: string[]): UserToolRequest[] {
  sequence = 0;
  return names.map((name, index) => request(name, { batchIndex: index }));
}

function member(index: number, timeoutMs = 5_000): UserToolBatchMember {
  return {
    requestId: `member-${index}`,
    batchIndex: index,
    name: 'workspace.read',
    concurrency: 'read',
    timeoutMs,
    serialKey: null,
  };
}

describe('tool batch lane', () => {
  it('runs four reads of one batch together, in recorded order', () => {
    const plan = toolBatchLane(
      batch(['workspace.read', 'workspace.read', 'workspace.read', 'workspace.read']),
    );
    expect(plan.lane).toBe('PARALLEL_READS');
    expect(plan.reason).toBe('READ_HEAD');
    expect(plan.members.map((item) => item.batchIndex)).toEqual([0, 1, 2, 3]);
    expect(plan.members.every((item) => item.concurrency === 'read')).toBe(true);
    expect(plan.members[0]!.timeoutMs).toBe(toolDefinition('workspace.read')!.timeoutMs);
    expect(plan.held).toEqual([]);
  });

  it('bounds the lane and holds the rest instead of stalling them silently', () => {
    const plan = toolBatchLane(
      batch([
        'workspace.read',
        'workspace.read',
        'workspace.read',
        'workspace.read',
        'workspace.read',
      ]),
    );
    expect(plan.members).toHaveLength(TOOL_BATCH_LIMITS.maxParallelReads);
    expect(plan.held.map((item) => item.reason)).toEqual(['LANE_FULL']);
  });

  it('never lets a read overtake an effect earlier in the same batch', () => {
    const plan = toolBatchLane([
      request('workspace.read', { batchIndex: 0 }),
      request('workspace.edit', { batchIndex: 1 }),
      request('workspace.read', { batchIndex: 2 }),
    ]);
    expect(plan.members.map((item) => item.batchIndex)).toEqual([0]);
    expect(plan.held.map((item) => [item.batchIndex, item.reason])).toEqual([
      [1, 'AWAITS_EFFECT'],
      [2, 'AWAITS_EFFECT'],
    ]);
  });

  it('gives an effect head a lane of one and names its serialization key', () => {
    const plan = toolBatchLane([
      request('workspace.edit', { batchIndex: 0 }),
      request('workspace.read', { batchIndex: 1 }),
    ]);
    expect(plan.lane).toBe('SERIAL');
    expect(plan.reason).toBe('WRITE_HEAD');
    expect(plan.members).toHaveLength(1);
    expect(plan.members[0]!.serialKey).toBe('workspace:workspace:src/main.ts');
    expect(plan.held.map((item) => item.reason)).toEqual(['AWAITS_EFFECT']);
  });

  it('gives an exclusive head a lane of one', () => {
    const plan = toolBatchLane([
      request('workspace.run', { batchIndex: 0 }),
      request('workspace.read', { batchIndex: 1 }),
    ]);
    expect(plan.lane).toBe('SERIAL');
    expect(plan.reason).toBe('EXCLUSIVE_HEAD');
    expect(plan.members.map((item) => item.name)).toEqual(['workspace.run']);
    expect(plan.held.map((item) => item.reason)).toEqual(['AWAITS_EFFECT']);
  });

  it('keeps actor-settled tools out of a lane: they have no work to overlap', () => {
    const plan = toolBatchLane([
      request('objects.read', { batchIndex: 0 }),
      request('workspace.read', { batchIndex: 1 }),
    ]);
    expect(plan.lane).toBe('SERIAL');
    expect(plan.reason).toBe('ACTOR_LOCAL_HEAD');
    expect(plan.held.map((item) => item.reason)).toEqual(['AWAITS_EFFECT']);
    const mixed = toolBatchLane([
      request('workspace.read', { batchIndex: 0 }),
      request('objects.read', { batchIndex: 1 }),
      request('workspace.read', { batchIndex: 2 }),
    ]);
    expect(mixed.members.map((item) => item.batchIndex)).toEqual([0]);
    expect(mixed.held.map((item) => [item.batchIndex, item.reason])).toEqual([
      [1, 'ACTOR_LOCAL'],
      [2, 'ACTOR_LOCAL'],
    ]);
    const shuffled = toolBatchLane([
      request('workspace.read', { batchIndex: 1 }),
      request('workspace.edit', { batchIndex: 0 }),
    ]);
    expect(shuffled.members.map((item) => item.batchIndex)).toEqual([0]);
    expect(shuffled.held.map((item) => item.batchIndex)).toEqual([1]);
  });

  it('is empty when nothing is queued and ignores already settled rows', () => {
    expect(toolBatchLane([]).members).toEqual([]);
    expect(toolBatchLane([request('workspace.read', { state: 'SUCCEEDED' })]).reason).toBe(
      'NO_QUEUED_BATCH',
    );
  });

  it('derives a released call exactly like the plan did', () => {
    const [read, edit] = batch(['workspace.read', 'workspace.edit']);
    expect(toolBatchMember(read!)).toMatchObject({
      requestId: read!.id,
      batchIndex: 0,
      concurrency: 'read',
      serialKey: null,
    });
    expect(toolBatchSerialKey(edit!)).toBe('workspace:workspace:src/main.ts');
  });
});

describe('tool batch execution', () => {
  it('rejects an oversized or effectful lane before invoking any executor', async () => {
    for (const members of [
      [0, 1, 2, 3, 4].map((i) => member(i)),
      [member(0), { ...member(1), concurrency: 'write' as const }],
    ]) {
      let started = 0;
      await expect(
        runToolBatch({ members, run: async () => ++started, settle: async () => {} }),
      ).rejects.toThrow('bounded lane');
      expect(started).toBe(0);
    }
  });
  it('starts every call before it settles any of them', async () => {
    let entered = 0;
    let unlock = () => {};
    const gate = new Promise<void>((resolve) => (unlock = resolve));
    const started: number[] = [];
    const settled: number[] = [];
    await runToolBatch({
      members: [0, 1, 2, 3].map((index) => member(index)),
      run: async (item) => {
        started.push(item.batchIndex);
        entered++;
        // A sequential executor would reach four only after the first settle.
        if (entered === 4) unlock();
        await gate;
        return item.batchIndex;
      },
      settle: async (outcome) => {
        settled.push(outcome.member.batchIndex);
      },
    });
    expect(started.sort()).toEqual([0, 1, 2, 3]);
    expect(settled).toEqual([0, 1, 2, 3]);
  });

  it('settles in recorded order even when the work finishes in reverse', async () => {
    const settled: Array<[number, string]> = [];
    const result = await runToolBatch({
      members: [0, 1, 2, 3].map((index) => member(index)),
      run: async (item) => {
        await new Promise((resolve) => setTimeout(resolve, (4 - item.batchIndex) * 10));
        return `value-${item.batchIndex}`;
      },
      settle: async (outcome) => {
        settled.push([
          outcome.member.batchIndex,
          outcome.ok ? (outcome.value as string) : outcome.code,
        ]);
      },
    });
    expect(result.settlementFailures).toEqual([]);
    expect(settled).toEqual([
      [0, 'value-0'],
      [1, 'value-1'],
      [2, 'value-2'],
      [3, 'value-3'],
    ]);
  });

  it('does not discard a sibling when one call fails', async () => {
    const settled: ToolBatchOutcome<number>[] = [];
    const result = await runToolBatch({
      members: [0, 1, 2, 3].map((index) => member(index)),
      run: async (item) => {
        if (item.batchIndex === 1)
          throw new HoraeError('WORKSPACE_ERROR', 'mirror is inconsistent');
        return item.batchIndex;
      },
      settle: async (outcome) => {
        settled.push(outcome);
      },
    });
    expect(settled).toHaveLength(4);
    expect(settled.map((outcome) => (outcome.ok ? 'ok' : outcome.code))).toEqual([
      'ok',
      'WORKSPACE_ERROR',
      'ok',
      'ok',
    ]);
    expect(result.outcomes.filter((outcome) => !outcome.ok)).toHaveLength(1);
  });

  it('terminates only the call whose deadline lapsed', async () => {
    const seen = new Map<number, AbortSignal>();
    const started = Date.now();
    const settled: ToolBatchOutcome<string>[] = [];
    await runToolBatch({
      members: [member(0, 2_000), member(1, 25), member(2, 2_000)],
      run: (item, signal) => {
        seen.set(item.batchIndex, signal);
        if (item.batchIndex === 1) return new Promise<string>(() => {});
        return new Promise<string>((resolve) => setTimeout(() => resolve('read'), 15));
      },
      settle: async (outcome) => {
        settled.push(outcome);
      },
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(settled.map((outcome) => (outcome.ok ? 'ok' : outcome.code))).toEqual([
      'ok',
      'TOOL_TIMEOUT',
      'ok',
    ]);
    expect(settled[1]).toMatchObject({ timedOut: true });
    expect(seen.get(1)!.aborted).toBe(true);
    expect(seen.get(0)!.aborted).toBe(false);
  });

  it('still records every settlement when one settlement throws', async () => {
    const settled: number[] = [];
    const result = await runToolBatch({
      members: [0, 1, 2].map((index) => member(index)),
      run: async (item) => item.batchIndex,
      settle: async (outcome) => {
        settled.push(outcome.member.batchIndex);
        if (outcome.member.batchIndex === 0)
          throw new HoraeError('STALE_OWNER', 'owner moved while settling');
      },
    });
    expect(settled).toEqual([0, 1, 2]);
    expect(result.settlementFailures.map((error) => (error as HoraeError).code)).toEqual([
      'STALE_OWNER',
    ]);
  });

  it('cancels the lane on the run signal without releasing a fake success', async () => {
    const controller = new AbortController();
    controller.abort();
    const settled: string[] = [];
    await runToolBatch({
      members: [0, 1].map((index) => member(index)),
      run: async () => 'never',
      settle: async (outcome) => {
        settled.push(outcome.ok ? 'ok' : outcome.code);
      },
      signal: controller.signal,
    });
    expect(settled).toEqual(['TOOL_CANCELLED', 'TOOL_CANCELLED']);
  });

  it('records a failed knowledge call with the conservative service envelope', () => {
    // The knowledge verifier only accepts KNOWLEDGE_SERVICE_ERROR with no source
    // conclusion and the whole scan reservation accounted. A deadline is one more
    // way the service failed to answer, so it must use that same envelope.
    const binding = {
      collectionId: 'papers',
      generationHash: 'a'.repeat(64),
      catalogHash: 'b'.repeat(64),
    };
    const call = {
      name: 'knowledge.search' as const,
      arguments: { query: 'relation', cursor: 0, limit: 8 },
    };
    const base = request('knowledge.search');
    const record: UserToolRequest = {
      ...base,
      call,
      knowledge: binding,
      scannedBytesReserved: 4096,
    };
    const result = failedToolResult(
      record,
      {
        requestId: base.id,
        attemptId: 'attempt',
        argsHash: base.argsHash,
        knowledge: binding,
        call,
      },
      'KNOWLEDGE_SERVICE_ERROR',
      "The pinned read-only knowledge service did not answer before this call's deadline.",
    ) as Record<string, unknown>;
    expect(result.status).toBe('ERROR');
    expect(result.truncated).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.scannedBytes).toBe(4096);
    expect(result.sourceRefs).toEqual([]);
    expect(result.payload).toEqual({
      kind: 'error',
      code: 'KNOWLEDGE_SERVICE_ERROR',
      message: "The pinned read-only knowledge service did not answer before this call's deadline.",
    });
  });

  it('refuses a duplicate member instead of double-settling one request', async () => {
    await expect(
      runToolBatch({
        members: [member(0), { ...member(0), batchIndex: 1 }],
        run: async () => 1,
        settle: async () => {},
      }),
    ).rejects.toThrow('cannot release a request twice');
  });
});
