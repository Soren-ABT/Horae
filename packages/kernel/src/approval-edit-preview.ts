import { copySource } from '../../workspaces/src/edit-preflight.js';
import { dirname } from 'node:path';
import {
  GetApprovalEditPreviewInputSchema,
  type ApprovalEditPreview,
} from '../../contracts/src/approval.js';
import { CHANGE_REVIEW_LIMITS } from '../../contracts/src/review.js';
import { projectEntry } from '../../contracts/src/project.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { checkEditBase, editedContent, loadWorkspaceSnapshot } from '../../workspaces/src/index.js';
import type { ApprovalAuthority } from './approval-state.js';

export function approvalEditPreview(
  raw: unknown,
  approvals: Pick<ApprovalAuthority, 'reviewSubject'>,
  artifacts: ArtifactStore,
): ApprovalEditPreview {
  const { taskId, approvalId, path } = GetApprovalEditPreviewInputSchema.parse(raw);
  const descriptor = approvals.reviewSubject(taskId, approvalId)?.descriptor;
  if (!descriptor || descriptor.call.name !== 'workspace.edit') return { status: 'stale' };
  const { expectedRevisionHash, edits } = descriptor.call.arguments;
  const edit = edits.find((item) => item.path === path);
  if (!edit || expectedRevisionHash !== descriptor.resourceRevisionHash)
    return { status: 'conflict' };
  const dataDir = dirname(artifacts.directory);
  const { manifest } = loadWorkspaceSnapshot(dataDir, descriptor.resourceRevisionHash);
  if (checkEditBase(manifest, edits)) return { status: 'conflict' };
  const entry = projectEntry(manifest, path);
  if (entry && entry.size > CHANGE_REVIEW_LIMITS.diffBytes) return { status: 'limit' };
  const before = entry && artifacts.read(entry.artifactHash);
  if (before && entry?.size !== before.length) return { status: 'conflict' };
  const candidate = editedContent(edit, before, copySource(artifacts, manifest, edit));
  if (!candidate.matched) return { status: 'conflict' };
  if (candidate.bytes && candidate.bytes.length > CHANGE_REVIEW_LIMITS.diffBytes)
    return { status: 'limit' };
  return {
    status: 'ready',
    before: before?.toString('utf8') ?? '',
    after: candidate.bytes?.toString('utf8') ?? '',
  };
}
