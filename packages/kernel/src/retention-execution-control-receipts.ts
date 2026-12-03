import { z } from 'zod';
import { ProjectSnapshotSummarySchema } from '../../contracts/src/project.js';
import { RemoteSnapshotSchema } from '../../contracts/src/execution-location.js';
import { PermissionStateViewSchema } from '../../contracts/src/sandbox.js';
import { RevertChangeSetViewSchema } from '../../contracts/src/review.js';
import { PreparedExecutionSchema, ExecutionHandleSchema } from '../../contracts/src/execution.js';
import {
  ProjectRetentionSchema,
  ConversationRetentionSchema,
  PresetRetentionSchema,
  projectRecordRetentionPolicy,
} from './retention-execution-project.js';
import {
  ExecutionJobRetentionSchema,
  executionJobRetention,
} from './retention-execution-effects.js';
import { Count, Hash, Id, Text, refs, result } from './retention-execution-types.js';
import { planningRecordRetentionPolicy } from './retention-execution-planning.js';

function executionClaimRetention(raw: unknown) {
  const value = z
    .strictObject({
      released: z.boolean(),
      job: ExecutionJobRetentionSchema,
      action: ExecutionJobRetentionSchema.shape.action,
      descriptor: PreparedExecutionSchema,
      handle: ExecutionHandleSchema.nullable(),
    })
    .parse(raw);
  const child = executionJobRetention(value.job, false);
  // Old PREPARING/RUNNING receipt snapshots do not decide whether the current job is unsettled.
  return result([
    ...child.edges,
    ...refs(value.descriptor.inputManifestHash, 'project-manifest', 'descriptor.inputManifestHash'),
    ...refs(value.descriptor.inputArchiveHash, 'opaque', 'descriptor.inputArchiveHash'),
    ...value.descriptor.inputEntries.flatMap((entry, index) =>
      refs(entry.artifactHash, 'opaque', `descriptor.inputEntries[${index}].artifactHash`),
    ),
  ]);
}
function revertRetention(raw: unknown) {
  const value = RevertChangeSetViewSchema.parse(raw);
  return result([
    ...refs(value.revisionHash, 'workspace-revision', 'revisionHash'),
    ...refs(value.revertedRevisionHash, 'workspace-revision', 'revertedRevisionHash'),
    ...refs(value.changeSet.revisionHash, 'workspace-revision', 'changeSet.revisionHash'),
    ...refs(
      value.changeSet.parentRevisionHash,
      'workspace-revision',
      'changeSet.parentRevisionHash',
    ),
    ...value.changeSet.files.flatMap((file, index) => [
      ...refs(file.beforeHash, 'opaque', `changeSet.files[${index}].beforeHash`),
      ...refs(file.afterHash, 'opaque', `changeSet.files[${index}].afterHash`),
    ]),
  ]);
}
/** Exact values persisted by worker control transactions; selection uses distinguishing protocol fields. */
export function executionControlReceiptRetentionPolicy(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (row.schemaVersion === 1 && 'approvedRevision' in row && 'items' in row)
    return planningRecordRetentionPolicy('task-plan', '', raw);
  if ('job' in row && 'descriptor' in row && 'handle' in row && 'released' in row)
    return executionClaimRetention(raw);
  if ('revertedRevisionHash' in row && 'changeSet' in row) return revertRetention(raw);
  if ('checkpointSequence' in row && 'restoredPaths' in row) {
    const value = z
      .strictObject({
        sessionId: Id,
        sourceSessionId: Id.optional(),
        checkpointSequence: Count,
        workspaceRevisionHash: Hash.nullable(),
        restoredPaths: Count,
      })
      .parse(raw);
    return result(refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'));
  }
  if ('roots' in row && 'primaryRootId' in row && 'deletedAt' in row && 'name' in row) {
    const value = ProjectRetentionSchema.parse(raw);
    return projectRecordRetentionPolicy('navigation-project', value.id, value);
  }
  if ('pinned' in row && 'archived' in row && 'presetRevision' in row && 'taskId' in row) {
    const value = ConversationRetentionSchema.parse(raw);
    return projectRecordRetentionPolicy('navigation-conversation', value.taskId, value);
  }
  if (
    'configArtifactHash' in row &&
    'primary' in row &&
    'collaboration' in row &&
    'budgetMicroUsd' in row
  ) {
    const value = PresetRetentionSchema.parse(raw);
    return projectRecordRetentionPolicy(
      'run-preset-version',
      value.id + ':' + value.revision,
      value,
    );
  }
  if ('defaultPresetId' in row && 'revision' in row) {
    z.strictObject({ revision: Count, defaultPresetId: Id.nullable() }).parse(raw);
    return result();
  }
  if (row.policyVersion === 'project-readonly-v1' && 'fileCount' in row && 'manifestHash' in row) {
    const value = ProjectSnapshotSummarySchema.parse(raw);
    return result(refs(value.manifestHash, 'project-manifest', 'manifestHash'));
  }
  if ('location' in row && 'project' in row && 'remoteTreeHash' in row) {
    const value = RemoteSnapshotSchema.parse(raw);
    return result(refs(value.project.manifestHash, 'project-manifest', 'project.manifestHash'));
  }
  if ('artifactHash' in row && 'fileName' in row && 'bytes' in row && 'createdAt' in row) {
    const value = z
      .strictObject({
        id: Id,
        taskId: Id,
        artifactHash: Hash,
        fileName: Text,
        bytes: Count,
        createdAt: Text,
      })
      .parse(raw);
    return result(refs(value.artifactHash, 'opaque', 'artifactHash'));
  }
  if ('preset' in row && 'enforcement' in row && 'protectedPaths' in row && 'mode' in row) {
    PermissionStateViewSchema.parse(raw);
    return result();
  }
  return undefined;
}
