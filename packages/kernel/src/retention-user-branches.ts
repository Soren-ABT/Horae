import { z } from 'zod';
import {
  CollaborationSlotSchema,
  CollaborationTurnSchema,
  CollaborationArtifactRefSchema,
} from '../../contracts/src/collaboration.js';
import { RealModelBindingSchema } from '../../contracts/src/model-execution.js';
import { UserTaskHandoffSchema, WorkFrontierSchema } from '../../contracts/src/user-task.js';
import { ClusterTaskPacketSchema } from '../../contracts/src/cluster.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import {
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionResult,
  type RetentionSnapshot,
  type UserRetentionResult,
} from './retention-user-common.js';
const Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Id = z.string().min(1),
  Count = z.number().int().nonnegative();
const Subagent = z.strictObject({
  id: Id,
  taskId: Id,
  childTaskId: Id,
  toolRequestId: Id,
  operationId: Id,
  parentRunId: Id,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  ownerEpoch: Count,
  depth: z.literal(1),
  budgetLimit: Count,
  maxSteps: Count,
  deadline: z.string(),
  state: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'ORPHANED', 'UNKNOWN']),
  reason: z.string().nullable(),
  resultArtifactHash: Hash.nullable(),
  createdAt: z.string(),
  settledAt: z.string().nullable(),
});
const Fork = z.strictObject({
  taskId: Id,
  parentTaskId: Id,
  parentRevision: Count,
  throughSequence: Count,
  sourceEventSequence: Count,
  sourceArtifactHash: Hash,
  createdAt: z.string(),
  inheritance: z.literal('public-history-and-readonly-sources-v1'),
});
export const USER_BRANCH_RECORD_KINDS = Object.freeze(['subagent', 'subagent-child', 'task-fork']);
export function userBranchRecordRetention(
  kind: string,
  _id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (kind === 'subagent') {
    const value = Subagent.parse(raw);
    return retentionResult(
      referencedArtifacts(value, [['resultArtifactHash', 'delegate-tool-result']]),
      [],
      [
        { kind: 'task', id: value.childTaskId, path: 'childTaskId' },
        { kind: 'user-tool-request', id: value.toolRequestId, path: 'toolRequestId' },
      ],
    );
  }
  if (kind === 'subagent-child') {
    const value = z.strictObject({ taskId: Id, subagentId: Id }).parse(raw);
    return retentionResult(
      [],
      [],
      [{ kind: 'subagent', id: value.subagentId, path: 'subagentId' }],
    );
  }
  if (kind === 'task-fork')
    return retentionResult(
      referencedArtifacts(Fork.parse(raw), [['sourceArtifactHash', 'task-fork-source']]),
    );
  return undefined;
}
function snapshot(kind: string, value: unknown, key = 'id'): RetentionSnapshot[] {
  if (value == null) return [];
  const id = (value as Record<string, unknown>)[key];
  if (typeof id !== 'string' || !id) throw new Error(`INVALID_SNAPSHOT_ID:${kind}`);
  return [{ kind, id, value }];
}
function userHandoff(raw: unknown): UserRetentionResult {
  const v = closedObject(
    raw,
    'version kind transition assurance previousHandoffArtifactHash eventCursor task root state nextPricing budget projectGrant knowledgeGrant workspace executionGrant toolBudget executionBudget messages turns tools artifactReferences carriedToolRequestIds reviews',
    'user-handoff',
  );
  z.literal(1).parse(v.version);
  z.literal('user-task-handoff').parse(v.kind);
  UserTaskHandoffSchema.omit({ artifactHash: true }).parse(v.transition);
  const arrays = ['messages', 'turns', 'tools', 'reviews'] as const;
  arrays.forEach((key) => z.array(z.unknown()).parse(v[key]));
  const snapshots = [
    ...snapshot('task', v.task),
    ...snapshot('user-root', v.root, 'taskId'),
    ...snapshot('user-state', v.state, 'taskId'),
    ...snapshot('user-project-grant', v.projectGrant, 'taskId'),
    ...snapshot('user-knowledge-grant', v.knowledgeGrant, 'taskId'),
    ...snapshot('user-workspace', v.workspace, 'taskId'),
    ...snapshot('user-execution-grant', v.executionGrant, 'taskId'),
    ...(v.messages as unknown[]).flatMap((x) => snapshot('user-message', x)),
    ...(v.turns as unknown[]).flatMap((x) => snapshot('user-turn', x)),
    ...(v.tools as unknown[]).flatMap((x) => snapshot('user-tool-request', x)),
    ...(v.reviews as unknown[]).flatMap((x) => snapshot('human-review', x)),
  ];
  return retentionResult(
    referencedArtifacts(v, [
      ['previousHandoffArtifactHash', 'user-handoff'],
      ['artifactReferences.*', 'opaque'],
    ]),
    [],
    [],
    snapshots,
  );
}
function runtimeHandoff(raw: unknown): UserRetentionResult {
  const v = z
    .strictObject({
      version: z.literal(1),
      taskId: Id,
      source: z.unknown(),
      target: z.enum(['SINGLE', 'ULTRA']),
      inputVersion: Count,
      contractVersion: Count,
      authorizationVersion: Count,
      root: z.unknown(),
      state: z.unknown(),
      reasoningUnits: z.array(z.unknown()),
      advisories: z.array(z.unknown()),
      settledTools: z.array(
        z.strictObject({ id: Id, artifactHash: Hash, receiptArtifactHash: Hash.optional() }),
      ),
      scopes: z.array(
        z.strictObject({
          id: Id,
          epoch: Count,
          packet: ClusterTaskPacketSchema,
          frontier: WorkFrontierSchema.nullable(),
          candidate: z
            .strictObject({
              artifactHash: Hash,
              operationId: Id,
              turnId: Id,
              scopeEpoch: Count,
              workspaceRevisionHash: Hash.nullable(),
            })
            .nullable(),
          resolution: z
            .strictObject({
              candidateArtifactHash: Hash,
              disposition: z.enum(['INCLUDE', 'REJECT', 'DEFER']),
              reason: z.string(),
            })
            .nullable(),
          workspaceRevisionHash: Hash.nullable(),
          baseWorkspaceRevisionHash: Hash.nullable(),
        }),
      ),
      deferredTools: z.array(z.unknown()),
    })
    .parse(raw);
  return retentionResult(
    referencedArtifacts(v, [
      ['settledTools.*.artifactHash', 'user-tool-result'],
      ['settledTools.*.receiptArtifactHash', 'user-tool-receipt'],
      ['scopes.*.workspaceRevisionHash', 'workspace-revision'],
      ['scopes.*.baseWorkspaceRevisionHash', 'workspace-revision'],
      ['scopes.*.packet.planVersion', 'work-plan'],
      ['scopes.*.packet.artifactHashes.*', 'opaque'],
      ['scopes.*.packet.inputVersions.*.artifactHash', 'opaque'],
      ['scopes.*.frontier.artifactHash', 'model-output'],
      ['scopes.*.candidate.artifactHash', 'model-output'],
      ['scopes.*.candidate.workspaceRevisionHash', 'workspace-revision'],
      ['scopes.*.resolution.candidateArtifactHash', 'model-output'],
    ]),
    [],
    [],
    [
      ...snapshot('task-runtime', v.source, 'taskId'),
      ...snapshot('user-root', v.root, 'taskId'),
      ...snapshot('user-state', v.state, 'taskId'),
      ...v.reasoningUnits.flatMap((x) => snapshot('reasoning-work-unit', x, 'workUnitId')),
      ...v.advisories.flatMap((x) => snapshot('reasoning-auto-advisory', x, 'workUnitId')),
      ...v.deferredTools.flatMap((x) => snapshot('user-tool-request', x)),
    ],
  );
}
export function userBranchArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'user-handoff') return userHandoff(raw);
  if (format === 'runtime-handoff') return runtimeHandoff(raw);
  if (format === 'collaboration-config') {
    const value = z
      .strictObject({
        version: z.literal(1),
        kind: z.literal('user-collaboration-config'),
        id: Id,
        taskId: Id,
        createdAt: z.string(),
        reason: z.string(),
        policyVersion: z.literal('sequential-review-v1'),
        primary: CollaborationSlotSchema,
        reviewer: CollaborationSlotSchema,
        rounds: Count,
        sourceRevision: Count,
        previousConfigArtifactHash: Hash.nullable(),
        assurance: z.literal('role-configuration-not-verification'),
      })
      .parse(raw);
    return retentionResult(
      referencedArtifacts(value, [['previousConfigArtifactHash', 'collaboration-config']]),
    );
  }
  if (format === 'collaboration-stage') {
    const value = CollaborationTurnSchema.extend({
      version: z.literal(1),
      kind: z.literal('collaboration-stage'),
      id: Id,
      taskId: Id,
      turnId: Id,
      artifactHash: Hash,
      createdAt: z.string(),
      candidate: CollaborationArtifactRefSchema.nullable(),
      review: CollaborationArtifactRefSchema.nullable(),
      modelBinding: RealModelBindingSchema,
      assurance: z.literal('model-proposal-not-independent-verification'),
    }).parse(raw);
    return retentionResult(
      referencedArtifacts(value, [
        ['artifactHash', 'model-output'],
        ['candidate.artifactHash', 'model-output'],
        ['review.artifactHash', 'model-output'],
      ]),
    );
  }
  if (format === 'task-fork-source') {
    const v = z
      .strictObject({
        version: z.literal(1),
        parentTaskId: Id,
        parentRevision: Count,
        sourceEventSequence: Count,
        throughSequence: Count,
        root: z.unknown(),
        messages: z.array(
          z.strictObject({
            id: Id,
            sequence: Count,
            role: z.enum(['user', 'assistant']),
            artifactHash: Hash,
          }),
        ),
        snapshotId: Id.nullable(),
        knowledgeBindings: z.array(z.unknown()),
      })
      .parse(raw);
    return combineRetention(
      retentionResult(
        referencedArtifacts(v, [['messages.*.artifactHash', 'opaque']]),
        [],
        v.snapshotId ? [{ kind: 'project-snapshot', id: v.snapshotId, path: 'snapshotId' }] : [],
        snapshot('user-root', v.root, 'taskId'),
      ),
      ...v.knowledgeBindings.map((b, i) => knowledgeBindingRetention(b, `knowledgeBindings[${i}]`)),
    );
  }
  return undefined;
}
