import { z } from 'zod';
import { TaskSchema, OperationSchema, EvidenceReceiptSchema } from '../../contracts/src/index.js';
import { Count, Hash, Id, refs, result } from './retention-execution-types.js';

const TaskView = z.strictObject({
  task: TaskSchema,
  operations: z.array(OperationSchema),
  evidence: z.array(EvidenceReceiptSchema),
  budget: z.strictObject({
    limit: Count,
    spent: Count,
    reserved: Count,
    unknown: Count,
    available: Count,
  }),
});
function operationReferences(raw: unknown, current: boolean) {
  const value = OperationSchema.parse(raw);
  const blockers =
    current && ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(value.status)
      ? ['UNSETTLED_OPERATION:' + value.status]
      : [];
  if (value.capability === 'model.generate') {
    const args = z
      .strictObject({
        requestArtifactHash: Hash,
        priceProfileHash: Hash,
        contextJobId: Id.optional(),
        scopeId: Id.optional(),
        scopeEpoch: Count.optional(),
      })
      .parse(value.arguments);
    return result(
      [
        ...refs(args.requestArtifactHash, 'model-request', 'arguments.requestArtifactHash'),
        ...refs(value.artifactHash, 'model-output', 'artifactHash'),
      ],
      blockers,
    );
  }
  if (value.capability === 'fixture.produce') {
    z.strictObject({
      mode: z.enum(['coding', 'research', 'reasoning', 'general']),
      fixtureServiceId: Id,
    }).parse(value.arguments);
    return result(refs(value.artifactHash, 'opaque', 'artifactHash'), blockers);
  }
  if (value.capability === 'agent.delegate') {
    z.strictObject({ subagentId: Id }).parse(value.arguments);
    return result(refs(value.artifactHash, 'delegate-tool-result', 'artifactHash'), blockers);
  }
  return result(refs(value.artifactHash, 'opaque', 'artifactHash'), [
    ...blockers,
    'UNSUPPORTED_OPERATION_CAPABILITY:' + value.capability,
  ]);
}
export function operationsRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  if (kind === 'checkpoint') {
    z.strictObject({ task: TaskSchema, eventCursor: Count }).parse(raw);
    return result();
  }
  if (kind === 'task') {
    TaskSchema.parse(raw);
    return result();
  }
  if (kind === 'operation') return operationReferences(raw, true);
  if (kind === 'evidence') {
    const value = EvidenceReceiptSchema.parse(raw);
    return result(refs(value.artifactHash, 'opaque', 'artifactHash'));
  }
  if (kind === 'outbox') {
    z.strictObject({
      operationId: Id,
      taskId: Id,
      status: z.enum(['PENDING', 'RELEASED', 'SETTLED', 'CANCELLED', 'UNKNOWN']),
    }).parse(raw);
    return result(); // Current operation, not a historical outbox snapshot, owns pending classification.
  }
  return undefined;
}
export function taskViewRetention(raw: unknown) {
  const value = TaskView.parse(raw),
    operations = value.operations.map((operation) => operationReferences(operation, false));
  return result(
    [
      ...operations.flatMap((operation) => operation.edges),
      ...value.evidence.flatMap((receipt, index) =>
        refs(receipt.artifactHash, 'opaque', `evidence[${index}].artifactHash`),
      ),
    ],
    operations.flatMap((operation) => operation.blockers),
  );
}
export function operationReceiptValueRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    Object.hasOwn(value, 'task') &&
    Object.hasOwn(value, 'operations') &&
    Object.hasOwn(value, 'evidence') &&
    Object.hasOwn(value, 'budget')
  )
    return taskViewRetention(raw);
  return undefined;
}
