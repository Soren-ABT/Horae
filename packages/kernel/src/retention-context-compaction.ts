import { z } from 'zod';
import { Id, Hash, Count, Text } from './retention-context-sources.js';
import { referencedArtifacts, retentionResult } from './retention-user-common.js';

const Trigger = z.enum(['PRESSURE', 'CONTEXT_OVERFLOW', 'MANUAL']);
const Record = z.strictObject({
  id: Id,
  sessionId: Id,
  taskId: Id.nullable(),
  consumerKey: Id,
  trigger: Trigger,
  state: z.enum(['RUNNING', 'COMMITTED', 'FAILED', 'ORPHANED']),
  surfaceOp: z.literal('REPLACE'),
  baseRevision: Count,
  from: Count,
  to: Count,
  shadowedSeqs: z.array(Count),
  shadowedTurnIds: z.array(Id),
  startedAt: Count,
  finishedAt: Count.optional(),
  provider: Text.nullable(),
  summaryHash: Hash.optional(),
  artifactHash: Hash.optional(),
  applied: z.boolean(),
  recovered: z.literal('APPLIED_AFTER_CRASH').optional(),
  failure: Text.optional(),
});
const Todo = z.strictObject({ summary: Text, nextSteps: z.array(Text), unresolved: z.array(Text) });
const Coverage = z.strictObject({
  retainedTurns: Count,
  retainedSources: z.array(Id),
  gaps: z.array(Text),
  discarded: z.array(
    z.strictObject({
      id: Id,
      kind: Text,
      artifactHash: Hash,
      exposure: Text,
      turnId: Id.nullable(),
    }),
  ),
});
const Restore = z.strictObject({
  rules: z.strictObject({ hash: Hash, bytes: Count }),
  packetHash: Hash,
  workspace: z.strictObject({ revisionHash: Hash.nullable(), projectSnapshotId: Id.nullable() }),
  tools: z.strictObject({ names: z.array(Text), hash: Hash }),
  todo: Todo.nullable(),
  originals: Count,
});
const Summary = z.strictObject({
  version: z.literal(1),
  kind: z.literal('context-compaction-summary'),
  id: Id,
  sessionId: Id,
  trigger: Trigger,
  surfaceOp: z.literal('REPLACE'),
  shadowedSeqs: z.array(Count),
  summary: z.strictObject({
    provider: Text,
    text: Text,
    pruned: Count,
    omitted: Count,
    degraded: z.boolean().optional(),
  }),
  coverage: Coverage,
  restore: Restore,
});
const Turn = z.strictObject({
  operationId: Id,
  turnId: Id,
  promptHash: Hash,
  completionHash: Hash,
  advertisedTools: z.array(Text).optional(),
});
const Cut = z.strictObject({
  version: z.literal(1),
  kind: z.literal('paired-native-history-cut'),
  sessionId: Id,
  baseRevision: Count,
  from: Count,
  to: Count,
  retired: z.array(Turn),
  currentWorkPacketHash: Hash,
  reason: z.literal('capacity'),
  sourceBoundary: Hash,
  compactionId: Id,
  surfaceOp: z.literal('REPLACE'),
  summaryHash: Hash.optional(),
  coverage: Coverage,
  restore: Restore,
});
export const COMPACTION_RECORD_KINDS = ['context-compaction', 'compaction-breaker'] as const;
export function compactionRecordRetention(kind: string, _id: string, raw: unknown) {
  if (kind === 'compaction-breaker') {
    z.strictObject({
      sessionId: Id,
      consecutive: Count,
      suspended: z.boolean(),
      suspendedAt: Count.optional(),
      lastFailure: Text.optional(),
      updatedAt: Count,
    }).parse(raw);
    return retentionResult();
  }
  if (kind !== 'context-compaction') return undefined;
  const value = Record.parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['summaryHash', 'context-compaction-summary'],
      ['artifactHash', 'context-history-cut'],
    ]),
    value.state === 'RUNNING' ? ['UNSETTLED_COMPACTION:RUNNING'] : [],
  );
}
export function compactionArtifactRetention(format: string, raw: unknown) {
  if (
    format !== 'context-compaction-summary' &&
    format !== 'context-history-cut' &&
    format !== 'context-compaction'
  )
    return undefined;
  const value =
    format === 'context-compaction-summary'
      ? Summary.parse(raw)
      : format === 'context-history-cut'
        ? Cut.parse(raw)
        : z.union([Summary, Cut]).parse(raw);
  const snapshotId = value.restore.workspace.projectSnapshotId;
  return retentionResult(
    referencedArtifacts(value, [
      ['coverage.discarded.*.artifactHash', 'opaque'],
      ['restore.workspace.revisionHash', 'workspace-revision'],
      ['summaryHash', 'context-compaction-summary'],
      ['retired.*.promptHash', 'opaque'],
      ['retired.*.completionHash', 'opaque'],
    ]),
    [],
    snapshotId
      ? [{ kind: 'project-snapshot', id: snapshotId, path: 'restore.workspace.projectSnapshotId' }]
      : [],
  );
}
export function compactionEventRetention(type: string, raw: unknown) {
  if (type === 'compaction/start') {
    z.strictObject({
      id: Id,
      sessionId: Id,
      trigger: Trigger,
      from: Count,
      to: Count,
      baseRevision: Count,
      shadowedSeqs: z.array(Count),
    }).parse(raw);
    return retentionResult();
  }
  if (type === 'compaction/summary') {
    const value = z
      .strictObject({
        id: Id,
        summaryHash: Hash,
        provider: Text,
        surfaceOp: z.literal('REPLACE'),
        pruned: Count,
        omitted: Count,
        gaps: z.array(Text),
        restore: z.strictObject({
          rules: Hash,
          tools: Hash,
          todo: Todo.nullable(),
          originals: Count,
        }),
      })
      .parse(raw);
    return retentionResult(
      referencedArtifacts(value, [['summaryHash', 'context-compaction-summary']]),
    );
  }
  if (type === 'compaction/end') {
    const value = z
      .union([
        z.strictObject({
          id: Id,
          state: z.literal('COMMITTED'),
          from: Count,
          to: Count,
          provider: Text.nullable(),
          summaryHash: Hash.optional(),
        }),
        z.strictObject({
          id: Id,
          state: z.literal('COMMITTED'),
          from: Count,
          to: Count,
          recovered: z.literal('APPLIED_AFTER_CRASH'),
        }),
        z.strictObject({ id: Id, state: z.literal('FAILED'), reason: Text }),
      ])
      .parse(raw);
    return retentionResult(
      referencedArtifacts(value, [['summaryHash', 'context-compaction-summary']]),
    );
  }
  if (type === 'compaction/orphaned') {
    z.strictObject({
      id: Id,
      from: Count,
      to: Count,
      baseRevision: Count,
      sessionRevision: Count,
      activeStart: Count,
    }).parse(raw);
    return retentionResult();
  }
  return undefined;
}
