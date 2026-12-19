import { z } from 'zod';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
} from '../../contracts/src/project.js';
import { WorkspaceRevisionSchema, WorkspaceRootSchema } from '../../contracts/src/workspace.js';
import { NavigationRootSchema } from '../../contracts/src/navigation.js';
import {
  ConfigureUserClusterInputSchema,
  ClusterRoleInputSchema,
} from '../../contracts/src/cluster.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';

const Review = z.strictObject({
  id: Id,
  taskId: Id,
  workspaceId: Id,
  revisionHash: Hash,
  decision: z.enum(['APPROVE', 'REJECT']),
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  createdAt: Text,
  assurance: z.literal('human-review-not-executed'),
});
const Workspace = z.strictObject({
  id: Id,
  taskId: Id,
  baseSnapshotId: Id,
  baseManifestHash: Hash,
  rootPath: Text.optional(),
  roots: z.array(WorkspaceRootSchema).optional(),
  revisionHash: Hash,
  initialRevisionHash: Hash,
  sequence: Count,
  state: z.enum(['ACTIVE', 'REVOKED']),
  authorizationVersion: Count,
  writtenBytesUsed: Count,
  reusedPrefixBytes: Count.optional(),
  writtenBytesReserved: Count,
  review: Review.nullable(),
});
const FrozenRole = ClusterRoleInputSchema.omit({ model: true }).extend({
  slot: CollaborationSlotSchema,
});
const {
  taskId: _taskId,
  expectedRevision: _revision,
  reason: _reason,
  roles: _roles,
  ...ClusterFields
} = ConfigureUserClusterInputSchema.shape;
const ClusterConfig = z.strictObject({ ...ClusterFields, roles: z.array(FrozenRole) });
const PresetFields = {
  id: Id,
  revision: Count,
  name: Text,
  purpose: z.enum(['TASK', 'REASONING']).optional(),
  mode: z.enum(['coding', 'research', 'reasoning', 'general']),
  primary: CollaborationSlotSchema,
  budgetMicroUsd: Count,
  maxSteps: Count,
  permissions: z.strictObject({ workspaceEdits: z.boolean() }),
  approvalMode: z.enum(['ASK', 'AUTO']),
  createdAt: Text,
  collaboration: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('SINGLE') }),
    z.strictObject({ kind: z.literal('PAIRED'), reviewer: CollaborationSlotSchema, rounds: Count }),
    z.strictObject({ kind: z.literal('DELEGATED'), cluster: ClusterConfig }),
    z.strictObject({ kind: z.literal('ULTRA'), cluster: ClusterConfig }),
  ]),
};
const Preset = z.strictObject({ ...PresetFields, configArtifactHash: Hash });
const PresetArtifact = z.strictObject({
  version: z.literal(1),
  kind: z.literal('run-preset'),
  ...PresetFields,
});
const Project = z.strictObject({
  id: Id,
  name: Text,
  revision: Count,
  roots: z.array(NavigationRootSchema),
  primaryRootId: Id.nullable(),
  createdAt: Text,
  updatedAt: Text,
  deletedAt: Text.nullable(),
});
const Conversation = z.strictObject({
  taskId: Id,
  revision: Count,
  title: Text,
  pinned: z.boolean(),
  archived: z.boolean(),
  projectId: Id.nullable(),
  presetId: Id.nullable(),
  presetRevision: Count.nullable(),
  createdAt: Text,
  updatedAt: Text,
});
export {
  Project as ProjectRetentionSchema,
  Conversation as ConversationRetentionSchema,
  Preset as PresetRetentionSchema,
};

export function projectRecordRetentionPolicy(kind: string, id: string, raw: unknown) {
  switch (kind) {
    case 'user-project-grant': {
      const value = z
        .strictObject({
          taskId: Id,
          snapshotId: Id,
          manifestHash: Hash,
          authorizationVersion: Count,
          state: z.enum(['ACTIVE', 'REVOKED']),
          policyVersion: z.literal('project-readonly-v1'),
        })
        .parse(raw);
      return result(
        refs(value.manifestHash, 'project-manifest', 'manifestHash'),
        [],
        link('project-snapshot', value.snapshotId, 'snapshotId'),
      );
    }
    case 'project-snapshot': {
      const value = ProjectSnapshotSummarySchema.parse(raw);
      return result(refs(value.manifestHash, 'project-manifest', 'manifestHash'));
    }
    case 'project-source':
      z.strictObject({ sourceRoot: Text }).parse(raw);
      return result([], [], link('project-snapshot', id, 'record-id'));
    case 'user-workspace': {
      const value = Workspace.parse(raw);
      return result(
        [
          ...refs(value.baseManifestHash, 'project-manifest', 'baseManifestHash'),
          ...refs(value.revisionHash, 'workspace-revision', 'revisionHash'),
          ...refs(value.initialRevisionHash, 'workspace-revision', 'initialRevisionHash'),
          ...refs(value.review?.revisionHash, 'workspace-revision', 'review.revisionHash'),
        ],
        [],
        link('project-snapshot', value.baseSnapshotId, 'baseSnapshotId'),
      );
    }
    case 'workspace-revision': {
      const value = z.strictObject({ taskId: Id, workspaceId: Id, revisionHash: Hash }).parse(raw);
      return result(refs(value.revisionHash, 'workspace-revision', 'revisionHash'));
    }
    case 'workspace-review': {
      const value = Review.parse(raw);
      return result(refs(value.revisionHash, 'workspace-revision', 'revisionHash'));
    }
    case 'workspace-write-budget':
      z.strictObject({
        writtenBytesUsed: Count,
        writtenBytesReserved: Count,
        reusedPrefixBytes: Count.optional(),
      }).parse(raw);
      return result();
    case 'run-preset-version': {
      const value = Preset.parse(raw);
      return result(refs(value.configArtifactHash, 'preset-config', 'configArtifactHash'));
    }
    case 'run-preset':
      z.strictObject({ id: Id, revision: Count, deletedAt: Text.nullable() }).parse(raw);
      return result();
    case 'navigation-project': {
      const value = Project.parse(raw);
      return result(
        [],
        [],
        value.roots.flatMap((root, index) =>
          link('project-snapshot', root.snapshotId, `roots[${index}].snapshotId`),
        ),
      );
    }
    case 'navigation-conversation': {
      const value = Conversation.parse(raw);
      return result(
        [],
        [],
        [
          ...link('task', value.taskId, 'taskId'),
          ...link('navigation-project', value.projectId, 'projectId'),
          ...link(
            'run-preset-version',
            value.presetId && value.presetRevision !== null
              ? value.presetId + ':' + value.presetRevision
              : null,
            'presetId/presetRevision',
          ),
        ],
      );
    }
    case 'navigation-preferences':
      z.strictObject({ revision: Count, defaultPresetId: Id.nullable() }).parse(raw);
      return result();
    default:
      return undefined;
  }
}

export function projectArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'preset-config') {
    PresetArtifact.parse(raw);
    return result();
  }
  if (format === 'project-manifest') {
    const value = ProjectManifestSchema.parse(raw);
    return result(
      value.entries.flatMap((entry, index) =>
        refs(entry.artifactHash, 'opaque', `entries[${index}].artifactHash`),
      ),
    );
  }
  if (format === 'workspace-revision') {
    const value = WorkspaceRevisionSchema.parse(raw);
    return result([
      ...refs(value.baseManifestHash, 'project-manifest', 'baseManifestHash'),
      ...refs(value.project.manifestHash, 'project-manifest', 'project.manifestHash'),
      ...refs(value.parentRevisionHash, 'workspace-revision', 'parentRevisionHash'),
      ...value.changes.flatMap((change, index) => [
        ...refs(change.beforeHash, 'opaque', `changes[${index}].beforeHash`),
        ...refs(change.afterHash, 'opaque', `changes[${index}].afterHash`),
      ]),
    ]);
  }
  return undefined;
}
