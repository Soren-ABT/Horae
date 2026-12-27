import { z } from 'zod';
import { ModelExecutionRecordSchema } from '../../contracts/src/model-execution.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { taskViewRetention } from './retention-execution-operations.js';
import { retainedCommitDetail } from './retention-commit.js';
import {
  combineRetention,
  retentionEdge,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';

const Id = z.string().min(1);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Prepared = z.strictObject({
  view: z.unknown(),
  execution: ModelExecutionRecordSchema.nullable(),
});
const Released = Prepared.safeExtend({
  released: z.boolean(),
  execution: ModelExecutionRecordSchema,
});
const Next = Prepared.safeExtend({
  contextJobId: Id.optional(),
  run: z.unknown(),
  turn: z.unknown(),
});

/** Exact return envelopes, independent of RPC receipt keys or UUID spelling. */
export function lifecycleReceiptRetentionPolicy(raw: unknown): UserRetentionResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.hasOwn(row, 'scope')) return undefined;
  if (!Object.hasOwn(row, 'view') || !Object.hasOwn(row, 'execution')) return undefined;
  const value = Object.hasOwn(row, 'released')
    ? Released.parse(raw)
    : Object.hasOwn(row, 'run') || Object.hasOwn(row, 'turn')
      ? Next.parse(raw)
      : Prepared.parse(raw);
  const snapshots: NonNullable<UserRetentionResult['snapshots']> = [];
  if (value.execution)
    snapshots.push({
      kind: 'model-execution',
      id: value.execution.operationId,
      value: value.execution,
      path: 'execution',
    });
  if ('run' in value && value.run != null) {
    const run = value.run as { id?: string };
    snapshots.push({ kind: 'user-run', id: Id.parse(run.id), value: run, path: 'run' });
  }
  if ('turn' in value && value.turn != null) {
    const turn = value.turn as { id?: string };
    snapshots.push({ kind: 'user-turn', id: Id.parse(turn.id), value: turn, path: 'turn' });
  }
  return combineRetention(taskViewRetention(value.view), retentionResult([], [], [], snapshots));
}

export function lifecycleEventRetentionPolicy(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (type === 'ExecutorError') {
    retainedCommitDetail(
      raw,
      z.strictObject({
        source: z.literal('trusted-runtime'),
        recovery: z.literal('Inspect preserved operations and evidence before retrying'),
      }),
    );
    return retentionResult();
  }
  if (type === 'ModelCostProfileBoundExceeded') {
    retainedCommitDetail(raw, z.strictObject({ operationId: Id }));
    return retentionResult();
  }
  if (type === 'ModelResultUnconfirmed') {
    z.strictObject({
      operationId: Id,
      reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    }).parse(raw);
    return retentionResult();
  }
  if (type === 'CandidateVersionRecorded') {
    const value = z
      .strictObject({ candidateId: Id, artifactHash: Hash, scopeId: Id.nullable() })
      .parse(raw);
    return retentionResult([retentionEdge(value.artifactHash, 'model-output', 'artifactHash')]);
  }
  if (type === 'UserProposalRecorded') {
    retainedCommitDetail(
      raw,
      z.strictObject({
        turnId: Id,
        operationId: Id,
        messageId: Id.nullable(),
        kind: z.union([WorkProposalSchema.shape.kind, z.enum(['answer', 'invalid'])]),
        fileDelivery: z.enum(['RECHECK', 'UNVERIFIED']).optional(),
        parseLevel: z.enum(['strict', 'fenced', 'embedded', 'truncated', 'failed']),
        runState: z.enum(['ACTIVE', 'PAUSING', 'PAUSED', 'STOPPED']),
      }),
    );
    return retentionResult();
  }
  return undefined;
}
