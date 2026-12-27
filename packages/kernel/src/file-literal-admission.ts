import { offerReadCopy } from './read-request.js';
import type { Task } from '../../contracts/src/index.js';
import { ProjectManifestSchema, projectEntry } from '../../contracts/src/project.js';
import type { UserMessageRecord, UserToolRequest } from '../../contracts/src/user-task.js';
import { WORKSPACE_LIMITS, type WorkspaceEdit } from '../../contracts/src/workspace.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { editedContent } from '../../workspaces/src/edit-content.js';
import { currentFileRequirements } from './file-requirements.js';
import { FileCheckpointSchema } from './file-checkpoint.js';
import { advertisedToolsInPrompt, issuedDeliveryProgress } from './native-tool-proposal.js';
import { activeRead, copyRequirement, issuedRead } from './read-proof.js';

type Records = Pick<Store, 'getRecord' | 'recordsForTask'>;
type Artifacts = Pick<ArtifactStore, 'read'>;

// Use the same byte conversion as the worker and approval preview, including
// BOM, line endings and multiple replacements. Never load a model-supplied hash.
function matchesLiteral(
  artifacts: Artifacts,
  request: UserToolRequest,
  edit: WorkspaceEdit,
  expected: Buffer,
  appendOnly: boolean,
) {
  if (edit.op === 'delete' || (appendOnly && edit.op !== 'append')) return false;
  if (edit.op === 'create') {
    const bytes = Buffer.from(edit.content);
    return (
      (!expected.length || bytes.length > 0) && expected.subarray(0, bytes.length).equals(bytes)
    );
  }
  const manifest = ProjectManifestSchema.parse(
    JSON.parse(artifacts.read(request.manifestHash).toString('utf8')),
  );
  const prior = manifest.entries.find((f) => f.path === edit.path);
  // Preserve the worker's normal stale-base conflict response. An invalid
  // base cannot be applied, even when a new revision appears after admission.
  if (!prior || prior.artifactHash !== edit.expectedHash) return !appendOnly;
  if (prior.size > WORKSPACE_LIMITS.writtenBytes) return false;
  const before = artifacts.read(prior.artifactHash);
  if (before.length !== prior.size) return false;
  const candidate = editedContent(edit, before);
  if (!candidate.matched || !candidate.bytes) return false;
  if (!appendOnly) return expected.equals(candidate.bytes);
  return (
    before.length < candidate.bytes.length &&
    expected.subarray(0, candidate.bytes.length).equals(candidate.bytes)
  );
}

// Only reject proposals. Do not synthesize an edit, grant permission, or
// upgrade an attempted create into a replacement of an existing file.
export function fileProposalRefusal(
  store: Records,
  artifacts: Artifacts,
  task: Task,
  batch: readonly UserToolRequest[],
  prompt?: string,
) {
  const first = batch.find((r) => r.call.name === 'workspace.edit');
  if (!first) return;
  const read = issuedRead(prompt);
  if (read?.readOnly) return 'FILE_OUTSIDE_REQUESTED_TARGETS' as const;
  if (read?.copyTo && (read.state !== 'confirmed' || !read.sourceHash))
    return 'FILE_READ_REQUIRED' as const;
  const issued = FileCheckpointSchema.safeParse(issuedDeliveryProgress(prompt));
  const copying = batch.some(
    (r) => r.call.name === 'workspace.edit' && r.call.arguments.edits.some((e) => e.op === 'copy'),
  );
  if (copying) {
    const offered = offerReadCopy(read, issued.data, advertisedToolsInPrompt(prompt));
    if (
      !offered ||
      !read?.sourceHash ||
      batch.length !== 1 ||
      first.call.name !== 'workspace.edit' ||
      first.call.arguments.edits.length !== 1 ||
      first.authorizationVersion !== task.authorizationVersion ||
      first.inputVersion !== task.inputVersion ||
      first.contractVersion !== task.contractVersion
    )
      return 'FILE_READ_REQUIRED' as const;
    const edit = first.call.arguments.edits[0]!;
    const goal = store.getRecord<{ goal: string }>('user-root', task.id)?.goal ?? '';
    const current = activeRead(
      task,
      goal,
      store.recordsForTask<UserMessageRecord>('user-message', task.id),
      artifacts,
    );
    if (
      edit.op !== 'copy' ||
      edit.path !== offered.path ||
      edit.sourcePath !== offered.sourcePath ||
      current?.copyTo !== offered.path ||
      current.path !== offered.sourcePath
    )
      return 'FILE_OUTSIDE_REQUESTED_TARGETS' as const;
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(artifacts.read(first.manifestHash).toString('utf8')),
    );
    const source = projectEntry(manifest, offered.sourcePath);
    if (
      !source ||
      source.artifactHash !== read.sourceHash ||
      source.size !== read.offsetBytes ||
      source.size > WORKSPACE_LIMITS.writtenBytes
    )
      return 'FILE_READ_REQUIRED' as const;
    if (projectEntry(manifest, offered.path)) return 'FILE_CREATE_CONFLICT' as const;
    return;
  }
  if (!issued.success) return;
  const { targets, exactContentRequired } = issued.data;
  if (!exactContentRequired && targets.every((t) => t.state === 'confirmed')) return;
  const current = currentFileRequirements(
    store,
    task,
    store.recordsForTask<UserMessageRecord>('user-message', task.id),
    artifacts,
    store.getRecord<{ goal: string }>('user-root', task.id)?.goal,
    first.workspaceId,
  );
  if (!current) return;
  const requirements = copyRequirement(current, read, artifacts);
  const expected =
    exactContentRequired && requirements.exactText !== undefined && targets.length === 1
      ? Buffer.from(requirements.exactText)
      : undefined;
  for (const r of batch) {
    if (r.call.name !== 'workspace.edit') continue;
    for (const edit of r.call.arguments.edits) {
      const target = targets.find(
        (t) => t.path === edit.path || (t.path === null && requirements.standalone),
      );
      if (!target) continue;
      if (
        (requirements.standalone || requirements.createPaths?.includes(edit.path)) &&
        !target.appendOnly &&
        target.state !== 'confirmed' &&
        (edit.op !== 'create' || target.state === 'present_without_receipt')
      )
        return 'FILE_CREATE_CONFLICT' as const;
      if (
        expected &&
        (target.state === 'confirmed' ||
          !matchesLiteral(artifacts, r, edit, expected, !!target.appendOnly))
      )
        return 'FILE_EXACT_CONTENT_MISMATCH' as const;
    }
  }
}
