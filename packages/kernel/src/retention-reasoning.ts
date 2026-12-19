import { z } from 'zod';
import { ReasoningAnswerDeliverySchema } from '../../contracts/src/reasoning-assist.js';
import { Count, Id, result } from './retention-execution-types.js';
import { taskViewRetention } from './retention-execution-operations.js';
import * as S from './retention-reasoning-schemas.js';
export {
  reasoningRecordRetentionPolicy,
  REASONING_RECORD_KINDS,
} from './retention-reasoning-records.js';
export { reasoningArtifactRetentionPolicy } from './retention-reasoning-artifacts.js';
export { reasoningEventRetentionPolicy } from './retention-reasoning-events.js';
export type { ReasoningRetentionArtifactFormat } from './retention-reasoning-references.js';

const ReasoningView = z.strictObject({
  autoAdvisory: S.Advisory.nullable(),
  unit: S.WorkUnit,
  view: z.unknown(),
  run: z.unknown().nullable(),
  stages: z.array(S.Stage),
  handoffs: z.array(S.Handoff),
  adoptions: z.array(S.Adoption),
  usage: z.strictObject({ spent: Count, reserved: Count, unknown: Count }),
  activeOperations: z.array(
    z.strictObject({
      operationId: Id,
      runId: Id,
      workUnitId: Id,
      epoch: Count,
      status: z.string(),
    }),
  ),
  allowedActions: z.strictObject({
    adopt: z.boolean(),
    answer: z.boolean(),
    answerDelivery: ReasoningAnswerDeliverySchema.optional(),
    pause: z.boolean(),
    resume: z.boolean(),
    cancel: z.boolean(),
    // Receipts made before the reply reviewer was retired include this action.
    check: z.boolean().optional(),
    handoff: z.boolean(),
  }),
});
export function reasoningReceiptValueRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if ('unit' in value && 'stages' in value && 'handoffs' in value) {
    const parsed = ReasoningView.parse(raw),
      view = taskViewRetention(parsed.view);
    const snapshots = [
      { kind: 'reasoning-work-unit', id: parsed.unit.workUnitId, value: parsed.unit },
      ...parsed.stages.map((item) => ({ kind: 'reasoning-stage', id: item.id, value: item })),
      ...parsed.handoffs.map((item) => ({ kind: 'reasoning-handoff', id: item.id, value: item })),
      ...parsed.adoptions.map((item) => ({ kind: 'reasoning-adoption', id: item.id, value: item })),
      ...(parsed.autoAdvisory
        ? [
            {
              kind: 'reasoning-auto-advisory',
              id: parsed.autoAdvisory.triggerId,
              value: parsed.autoAdvisory,
            },
          ]
        : []),
      ...(parsed.run
        ? [{ kind: 'user-run', id: z.object({ id: Id }).parse(parsed.run).id, value: parsed.run }]
        : []),
    ];
    return { ...view, snapshots };
  }
  if ('units' in value && 'total' in value && 'nextOffset' in value) {
    const parsed = z
      .strictObject({ units: z.array(S.WorkUnit), total: Count, nextOffset: Count.nullable() })
      .parse(raw);
    return {
      ...result(),
      snapshots: parsed.units.map((unit) => ({
        kind: 'reasoning-work-unit',
        id: unit.workUnitId,
        value: unit,
      })),
    };
  }
  if ('triggers' in value && 'total' in value && 'nextOffset' in value) {
    const parsed = z
      .strictObject({ triggers: z.array(S.Trigger), total: Count, nextOffset: Count.nullable() })
      .parse(raw);
    return {
      ...result(),
      snapshots: parsed.triggers.map((trigger) => ({
        kind: 'reasoning-auto-trigger',
        id: trigger.id,
        value: trigger,
      })),
    };
  }
  if ('policy' in value && 'view' in value && 'effect' in value) {
    const parsed = z
      .strictObject({
        policy: S.Policy,
        view: z.unknown(),
        effect: z
          .strictObject({
            workUnitId: Id,
            sourceRunId: Id,
            epochBefore: Count,
            operationIds: z.array(Id),
          })
          .nullable(),
      })
      .parse(raw);
    return {
      ...taskViewRetention(parsed.view),
      snapshots: [{ kind: 'reasoning-policy', id: parsed.policy.taskId, value: parsed.policy }],
    };
  }
  return undefined;
}
