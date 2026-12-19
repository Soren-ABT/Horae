import { z } from 'zod';
import {
  PermissionPresetIdSchema,
  SandboxModeSchema,
  ApprovalPolicyModeSchema,
} from '../../contracts/src/sandbox.js';
import { retainedCommitDetail } from './retention-commit.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';

const Metadata = {
  ModelRequestRefusalRecovered: z.strictObject({ operationId: Id }),
  ClusterDisabled: z.strictObject({ reason: Text, closedTask: z.literal(true).optional() }),
  ObjectTransformReleased: z.strictObject({ requestId: Id, jobId: Id }),
  UserPermissionChanged: z.strictObject({
    preset: PermissionPresetIdSchema,
    sandbox: SandboxModeSchema,
    approval: ApprovalPolicyModeSchema,
  }),
  UserProjectRevoked: z.strictObject({
    snapshotId: Id,
    priorDisclosureCannotBeRecalled: z.literal(true),
  }),
  WorkCoordinationRejected: z.strictObject({ operationId: Id, reason: Text }),
  WorkDeadlineReached: z.strictObject({ pendingActionsPreserved: z.boolean() }),
};
export const EXECUTION_EXTRA_EVENT_TYPES = [
  ...Object.keys(Metadata),
  'TaskPlanChanged',
  'ArtifactExported',
  'ChangeSetReverted',
  'ObjectToolSettled',
  'ReviewGateRemoved',
  'UserProjectBound',
];
export function executionExtraEventRetentionPolicy(type: string, raw: unknown) {
  if (type === 'TaskPlanChanged') {
    const value = z
      .strictObject({
        action: z.enum(['EDIT', 'APPROVE', 'START', 'SET_ITEM', 'CLOSE']),
        revision: Count,
        version: Count,
        runId: Id.nullable(),
      })
      .parse(raw);
    return result([], [], link('user-run', value.runId, 'runId'));
  }
  const schema = Metadata[type as keyof typeof Metadata];
  if (schema) {
    retainedCommitDetail(raw, schema);
    return result();
  }
  if (type === 'ReviewGateRemoved') {
    z.strictObject({}).parse(raw);
    return result();
  }
  if (type === 'ArtifactExported') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({ artifactHash: Hash, fileName: Text, bytes: Count }),
    );
    return result(refs(value.artifactHash, 'opaque', 'detail.artifactHash'));
  }
  if (type === 'ChangeSetReverted') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({
        revisionHash: Hash,
        revertedRevisionHash: Hash,
        files: Count,
        reason: Text,
      }),
    );
    return result([
      ...refs(value.revisionHash, 'workspace-revision', 'detail.revisionHash'),
      ...refs(value.revertedRevisionHash, 'workspace-revision', 'detail.revertedRevisionHash'),
    ]);
  }
  if (type === 'ObjectToolSettled') {
    const value = retainedCommitDetail(
      raw,
      z.strictObject({ requestId: Id, resultArtifactHash: Hash }),
    );
    return result(
      refs(value.resultArtifactHash, 'object-tool-result', 'detail.resultArtifactHash'),
      [],
      link('user-tool-request', value.requestId, 'detail.requestId'),
    );
  }
  if (type === 'UserProjectBound') {
    const value = retainedCommitDetail(raw, z.strictObject({ snapshotId: Id, manifestHash: Hash }));
    return result(
      refs(value.manifestHash, 'project-manifest', 'detail.manifestHash'),
      [],
      link('project-snapshot', value.snapshotId, 'detail.snapshotId'),
    );
  }
  return undefined;
}
