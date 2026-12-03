import { z } from 'zod';
import { ReasoningConsumerSchema } from '../../contracts/src/reasoning-assist.js';
import { Id, Count, Hash, Text, result, link } from './retention-execution-types.js';
import { retainedCommitDetail } from './retention-commit.js';

const turnEvents = new Set([
  'AutoReasoningForbiddenAction',
  'StaleAutomaticAdviceResponse',
  'AutomaticAdviceResponseRejected',
  'UnboundAutomaticAdviceDisposition',
]);
export function reasoningEventRetentionPolicy(type: string, raw: unknown) {
  if (type === 'ReasoningAutoTriggerRecorded') {
    const value = z
      .strictObject({
        triggerId: Id,
        evidenceKey: Hash,
        status: z.enum(['STARTED', 'SKIPPED']),
        reason: Text,
      })
      .parse(raw);
    return result([], [], link('reasoning-auto-trigger', value.triggerId, 'triggerId'));
  }
  if (type === 'RootReasoningRequested') {
    const value = z
      .strictObject({ turnId: Id, started: z.boolean(), reason: Text, workUnitId: Id.optional() })
      .parse(raw);
    return result(
      [],
      [],
      [
        ...link('user-turn', value.turnId, 'turnId'),
        ...link('reasoning-work-unit', value.workUnitId, 'workUnitId'),
      ],
    );
  }
  if (turnEvents.has(type)) {
    const value = retainedCommitDetail(raw, z.strictObject({ turnId: Id }));
    return result([], [], link('user-turn', value.turnId, 'turnId'));
  }
  if (type === 'ScopedReasoningResponseObserved') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({ turnId: Id, consumer: ReasoningConsumerSchema }),
    );
    return result([], [], link('user-turn', value.turnId, 'turnId'));
  }
  if (type === 'ReasoningLateOrUnsettledStage' || type === 'ReasoningStageObserved') {
    const value = retainedCommitDetail(raw, z.strictObject({ workUnitId: Id, turnId: Id }));
    return result(
      [],
      [],
      [
        ...link('reasoning-work-unit', value.workUnitId, 'workUnitId'),
        ...link('user-turn', value.turnId, 'turnId'),
      ],
    );
  }
  if (type === 'ReasoningWorkUnitStarted') {
    const value = retainedCommitDetail(raw, z.strictObject({ workUnitId: Id, runId: Id }));
    return result(
      [],
      [],
      [
        ...link('reasoning-work-unit', value.workUnitId, 'workUnitId'),
        ...link('user-run', value.runId, 'runId'),
      ],
    );
  }
  if (type === 'ReasoningDialogueUpdated') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({
        workUnitId: Id,
        state: z.enum(['ACTIVE', 'WAITING', 'PAUSED', 'FAILED', 'RETURNED', 'STALE']),
        reason: z.string().nullable(),
      }),
    );
    return result([], [], link('reasoning-work-unit', value.workUnitId, 'workUnitId'));
  }
  if (type === 'ReasoningCancelled' || type === 'ReasoningControlled') {
    const value = retainedCommitDetail(
      raw,
      type === 'ReasoningCancelled'
        ? z.strictObject({ workUnitId: Id })
        : z.strictObject({
            workUnitId: Id,
            action: z.enum(['PAUSE', 'RESUME', 'CANCEL', 'ANSWER']),
          }),
    );
    return result([], [], link('reasoning-work-unit', value.workUnitId, 'workUnitId'));
  }
  if (type === 'ReasoningCheckRecorded') {
    const value = retainedCommitDetail(raw, z.strictObject({ workUnitId: Id, checkId: Id }));
    return result([], [], link('reasoning-check', value.checkId, 'checkId'));
  }
  if (type === 'ReasoningHandoffPublished') {
    const value = retainedCommitDetail(raw, z.strictObject({ workUnitId: Id, handoffId: Id }));
    return result([], [], link('reasoning-handoff', value.handoffId, 'handoffId'));
  }
  if (type === 'ReasoningResultAdopted') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({
        workUnitId: Id,
        handoffId: Id,
        decision: z.enum(['INCLUDE', 'RETAIN', 'REJECT', 'DEFER']),
        dependencyDisposition: z.literal('RETURNED_UNRESOLVED'),
      }),
    );
    return result([], [], link('reasoning-handoff', value.handoffId, 'handoffId'));
  }
  if (type === 'ReasoningPolicyConfigured') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({
        policyRevision: Count,
        mode: z.enum(['OFF', 'MANUAL', 'AUTO']),
        effect: z
          .strictObject({
            workUnitId: Id,
            sourceRunId: Id,
            epochBefore: Count,
            operationIds: z.array(Id),
          })
          .nullable(),
      }),
    );
    return result(
      [],
      [],
      (value.effect?.operationIds ?? []).flatMap((id, index) =>
        link('operation', id, `effect.operationIds[${index}]`),
      ),
    );
  }
  return undefined;
}
