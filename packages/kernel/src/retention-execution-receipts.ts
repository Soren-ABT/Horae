import { z } from 'zod';
import { ModelExecutionRecordSchema } from '../../contracts/src/model-execution.js';
import {
  ClusterPlanRetentionSchema as Plan,
  ClusterScopeRetentionSchema as Scope,
  ClusterTurnRetentionSchema as Turn,
  ClusterMessageRetentionSchema as Message,
  clusterRecordRetentionPolicy,
} from './retention-execution-cluster.js';
import { userCoreRecordRetention } from './retention-user-core.js';
import { taskViewRetention } from './retention-execution-operations.js';
import { Count, Hash, Id, Text, refs, result } from './retention-execution-types.js';

const Budget = z.strictObject({
  limit: Count,
  spent: Count,
  reserved: Count,
  unknown: Count,
  available: Count,
});
const ViewScope = Scope.extend({
  reasoningConsumer: z
    .strictObject({ scopeId: Id, epoch: Count, premiseVersion: Hash })
    .nullable()
    .optional(),
});
const ClusterView = z.strictObject({
  dispatchOrder: z
    .array(
      z.strictObject({ scopeId: Id, criticalPath: Count, unblocks: Count, readySequence: Count }),
    )
    .optional(),
  plan: Plan.nullable(),
  scopes: z.array(ViewScope),
  messages: z.array(Message.extend({ message: Text })),
  nextAfterSequence: Count.nullable(),
  hasMore: z.boolean(),
  budget: Budget,
  minimumRootCalls: Count,
  protectedRootMicroUsd: Count,
  protectedReasoningMicroUsd: Count,
  activeCalls: Count,
  providerActive: z.strictObject({ openai: Count, anthropic: Count, google: Count }),
  rootReady: z.boolean(),
  unresolvedScopeIds: z.array(Id),
  eventSequence: Count,
});
function clusterViewRetention(raw: unknown) {
  const value = ClusterView.parse(raw);
  const children = [
    ...(value.plan
      ? [clusterRecordRetentionPolicy('cluster-plan', value.plan.id, value.plan)!]
      : []),
    ...value.scopes.map(({ reasoningConsumer: _consumer, ...scope }) =>
      clusterRecordRetentionPolicy('cluster-scope', scope.id, scope)!,
    ),
    ...value.messages.map(({ message: _text, ...message }) =>
      clusterRecordRetentionPolicy('cluster-message', message.id, message)!,
    ),
  ];
  return result(
    children.flatMap((child) => child.edges),
    children.flatMap((child) => child.blockers),
  );
}
export function clusterReceiptValueRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  if (
    Object.hasOwn(input, 'plan') &&
    Object.hasOwn(input, 'rootReady') &&
    Object.hasOwn(input, 'scopes')
  )
    return clusterViewRetention(raw);
  if (
    Object.hasOwn(input, 'scope') &&
    Object.hasOwn(input, 'turn') &&
    Object.hasOwn(input, 'view')
  ) {
    const value = z
      .strictObject({
        contextJobId: Id.optional(),
        view: z.unknown(),
        scope: Scope.nullable(),
        turn: Turn.nullable(),
        execution: ModelExecutionRecordSchema.nullable(),
        reason: Text.nullable(),
        executionJobId: Id.nullable(),
        knowledgeToolRequestId: Id.optional(),
      })
      .parse(raw);
    const view = taskViewRetention(value.view);
    const scope = value.scope
      ? clusterRecordRetentionPolicy('cluster-scope', value.scope.id, value.scope)
      : undefined;
    const model = value.execution
      ? userCoreRecordRetention('model-execution', value.execution.operationId, value.execution)
      : undefined;
    // Receipt snapshots retain references; the current operation/job records alone own pending state.
    return result(
      [
        ...view.edges,
        ...(scope?.edges ?? []),
        ...(model?.edges ?? []),
        ...refs(value.turn?.contextArtifactHash, 'user-context', 'turn.contextArtifactHash'),
        ...refs(value.turn?.requestArtifactHash, 'model-request', 'turn.requestArtifactHash'),
        ...refs(value.turn?.responseArtifactHash, 'model-output', 'turn.responseArtifactHash'),
      ],
      [...view.blockers, ...(scope?.blockers ?? []), ...(model?.blockers ?? [])],
      model?.records,
    );
  }
  return undefined;
}
