import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import {
  ProjectManifestSchema,
  PROJECT_LIMITS,
  projectEntry,
  type ProjectManifest,
} from '../../contracts/src/project.js';
import { editedContent } from '../../workspaces/src/edit-content.js';
import {
  WorkspaceToolCallSchema,
  WorkspaceToolResultSchema,
  type WorkspaceEdit,
} from '../../contracts/src/workspace.js';
import { WorkspaceToolReceiptSchema, type UserToolRequest } from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { EditTarget } from './task-read-ledger.js';

type Artifacts = Pick<ArtifactStore, 'read'>;

function attributedToTask(request: UserToolRequest) {
  return (
    (!request.consumer || request.consumer.taskId === request.taskId) &&
    (!request.originRuntime || request.originRuntime.taskId === request.taskId)
  );
}

// Successful patches locate all hunks against one original file before
// rebuilding it in source order. Only that ordering is immaterial. Compare
// whole old/new pairs with multiplicity; never normalize paths or whitespace.
export function editIdentity(edit: WorkspaceEdit) {
  return edit.op === 'patch'
    ? canonicalJson({ ...edit, hunks: edit.hunks.map((h) => canonicalJson(h)).sort() })
    : canonicalJson(edit);
}

export function editArgumentsMatch(r: UserToolRequest) {
  return (
    r.call?.name === 'workspace.edit' &&
    WorkspaceToolCallSchema.safeParse(r.call).success &&
    createHash('sha256').update(canonicalJson(r.call)).digest('hex') === r.argsHash
  );
}

/** Confirm both the outcome and the exact authority which settled it.
 * A malformed historical record proves nothing. Normal admission still
 * enforces every original precondition when a shortcut is unavailable. */
export function recordedEditResult(artifacts: Artifacts, r: UserToolRequest, local: boolean) {
  if (
    !attributedToTask(r) ||
    !r.attemptId ||
    !r.workspaceId ||
    !r.revisionHash ||
    !r.receiptArtifactHash ||
    !r.resultArtifactHash ||
    !editArgumentsMatch(r)
  )
    return;
  try {
    const receipt = JSON.parse(artifacts.read(r.receiptArtifactHash, 8192).toString('utf8'));
    if (local) {
      if (
        canonicalJson(receipt) !==
        canonicalJson({
          version: 1,
          executorVersion: 'workspace-local-v1',
          requestId: r.id,
          attemptId: r.attemptId,
          argsHash: r.argsHash,
          workspaceId: r.workspaceId,
          revisionHash: r.revisionHash,
          resultArtifactHash: r.resultArtifactHash,
        })
      )
        return;
    } else {
      const proof = WorkspaceToolReceiptSchema.parse(receipt);
      if (
        proof.requestId !== r.id ||
        proof.attemptId !== r.attemptId ||
        proof.argsHash !== r.argsHash ||
        proof.workspaceId !== r.workspaceId ||
        proof.revisionHash !== r.revisionHash ||
        proof.snapshotId !== r.snapshotId ||
        proof.manifestHash !== r.manifestHash ||
        proof.resultArtifactHash !== r.resultArtifactHash
      )
        return;
    }
    const result = WorkspaceToolResultSchema.parse(
      JSON.parse(artifacts.read(r.resultArtifactHash, 32768).toString('utf8')),
    );
    if (
      result.status === r.resultStatus &&
      result.workspaceId === r.workspaceId &&
      result.revisionHash === r.revisionHash &&
      result.snapshotId === r.snapshotId &&
      result.manifestHash === r.manifestHash &&
      result.nextCursor === null &&
      result.nextOffsetBytes === null &&
      !result.truncated
    )
      return result;
  } catch {
    return;
  }
}

// A workspace diff omits unchanged paths. Prove each omission by replaying the
// original edit in memory, with the same BOM, line ending and match rules.
function unchangedSibling(artifacts: Artifacts, edit: WorkspaceEdit) {
  if (edit.op === 'create' || edit.op === 'copy' || edit.op === 'delete') return false;
  try {
    const matches = (bytes: Buffer) =>
      createHash('sha256').update(bytes).digest('hex') === edit.expectedHash;
    let original: Buffer | undefined = edit.op === 'write' ? Buffer.from(edit.content) : undefined;
    if (!original || !matches(original)) {
      original = artifacts.read(edit.expectedHash, PROJECT_LIMITS.fileBytes);
      if (!matches(original)) return false;
    }
    const replay = editedContent(edit, original);
    return replay.matched && replay.bytes !== null && replay.bytes.equals(original);
  } catch {
    return false;
  }
}

/** A published edit must have passed normal workspace settlement. Local refusals
 * and failed, partial or detached receipts never establish a prior write. */
export function confirmedEdit(artifacts: Artifacts, r: UserToolRequest, workspaceId: string) {
  if (
    r.call?.name !== 'workspace.edit' ||
    r.state !== 'SUCCEEDED' ||
    r.resultStatus !== 'OK' ||
    r.workspaceId !== workspaceId ||
    r.call.arguments?.expectedRevisionHash !== r.revisionHash
  )
    return;
  const result = recordedEditResult(artifacts, r, false);
  if (result?.payload.kind !== 'edit' || result.payload.nextRevisionHash === r.revisionHash) return;
  const edits = new Map(r.call.arguments.edits.map((e) => [e.path, e]));
  for (const change of result.payload.changes) {
    const edit = edits.get(change.path);
    if (
      !edit ||
      change.beforeHash !== edit.expectedHash ||
      (edit.op === 'create' &&
        createHash('sha256').update(edit.content).digest('hex') !== change.afterHash) ||
      (edit.op === 'copy' &&
        !copyMatches(artifacts, r.manifestHash, edit.sourcePath, change.afterHash)) ||
      (change.afterHash === null) !== (edit.op === 'delete')
    )
      return;
    edits.delete(change.path);
  }
  for (const edit of edits.values()) if (!unchangedSibling(artifacts, edit)) return;
  return result.payload;
}

/** Ignore only the outer revision and order. Each operation, including its
 * pinned file base, must match an immutable receipt and the current head.
 * Never split the transaction, refresh a precondition or manufacture success. */
export function replayedEdit(
  artifacts: Artifacts,
  current: UserToolRequest,
  manifest: ProjectManifest,
  prior: (targets: readonly EditTarget[]) => Iterable<UserToolRequest>,
) {
  if (current.call.name !== 'workspace.edit' || !current.workspaceId || !attributedToTask(current))
    return;
  const edits = current.call.arguments.edits;
  const pending = new Map<string, { i: number; exact: string; head: string | null }>();
  for (const [i, edit] of edits.entries()) {
    const head = projectEntry(manifest, edit.path)?.artifactHash ?? null;
    if (head !== edit.expectedHash) pending.set(edit.path, { i, exact: editIdentity(edit), head });
  }
  if (!pending.size || !editArgumentsMatch(current)) return;
  const matched: number[] = [];
  const targets: EditTarget[] = edits
    .filter((e) => pending.has(e.path))
    .map((e) => [e.path, e.expectedHash]);
  for (const prev of prior(targets)) {
    if (
      prev.id === current.id ||
      prev.taskId !== current.taskId ||
      prev.inputVersion !== current.inputVersion ||
      prev.contractVersion !== current.contractVersion ||
      prev.authorizationVersion !== current.authorizationVersion ||
      prev.workspaceId !== current.workspaceId ||
      prev.consumer?.scopeId !== current.consumer?.scopeId ||
      prev.consumer?.workUnitId !== current.consumer?.workUnitId ||
      prev.ruleFingerprint !== current.ruleFingerprint ||
      prev.call?.name !== 'workspace.edit' ||
      prev.state !== 'SUCCEEDED' ||
      prev.resultStatus !== 'OK' ||
      !Array.isArray(prev.call.arguments?.edits)
    )
      continue;
    const candidates = prev.call.arguments.edits.filter((e) => pending.has(e?.path));
    if (!candidates.length || !WorkspaceToolCallSchema.safeParse(prev.call).success) continue;
    const same = candidates.filter((e) => pending.get(e.path)!.exact === editIdentity(e));
    if (!same.length) continue;
    const proof = confirmedEdit(artifacts, prev, current.workspaceId);
    if (!proof) continue;
    for (const e of same) {
      const change = proof.changes.find((c) => c.path === e.path);
      if (
        !change ||
        change.beforeHash !== e.expectedHash ||
        change.afterHash !== pending.get(e.path)!.head
      )
        continue;
      matched.push(pending.get(e.path)!.i);
      pending.delete(e.path);
    }
    if (!pending.size) break;
  }
  if (!matched.length) return;
  const all = matched.length === edits.length;
  return {
    status: 'CONFLICT' as const,
    code: all ? 'WORKSPACE_EDIT_ALREADY_APPLIED' : 'WORKSPACE_EDIT_PARTIALLY_APPLIED',
    message:
      'No new write. Prior successful edits still match the recorded workspace head at zero-based indices [' +
      matched.sort((a, b) => a - b).join(',') +
      ']. ' +
      (all
        ? 'Do not repeat them. Review the current result.'
        : 'The entire new transaction was skipped. Inspect the remaining targets and submit only outstanding work with fresh hashes.'),
  };
}

function copyMatches(
  artifacts: Artifacts,
  manifestHash: string,
  sourcePath: string,
  after: string | null,
) {
  try {
    const bytes = artifacts.read(manifestHash);
    if (createHash('sha256').update(bytes).digest('hex') !== manifestHash) return false;
    return (
      projectEntry(ProjectManifestSchema.parse(JSON.parse(bytes.toString('utf8'))), sourcePath)
        ?.artifactHash === after
    );
  } catch {
    return false;
  }
}
