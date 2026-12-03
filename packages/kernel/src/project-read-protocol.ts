import {
  ProjectToolResultSchema,
  type ProjectSnapshotSummary,
  type ProjectToolResult,
} from '../../contracts/src/project.js';
import {
  ProjectToolReceiptSchema,
  type ProjectToolReceipt,
} from '../../contracts/src/user-task.js';
import { executeProjectTool } from '../../projects/src/index.js';

/** Frozen identity supplied by the admitting actor; this module never grants a read. */
export interface ProjectReadIdentity {
  requestId: string;
  attemptId: string;
  argsHash: string;
  summary: Pick<ProjectSnapshotSummary, 'id' | 'manifestHash'>;
}

/** Shared synchronous executor for released root calls and transactional scope reads. */
export function executeProjectRead(
  dataDir: string,
  summary: ProjectSnapshotSummary,
  call: unknown,
): ProjectToolResult {
  return ProjectToolResultSchema.parse(executeProjectTool(dataDir, summary, call));
}

/** A failed external read retains its admitted scan debt and carries no source conclusion. */
export function failedProjectRead(
  summary: ProjectReadIdentity['summary'],
  scannedBytesReserved: number,
  code: string,
  message: string,
): ProjectToolResult {
  return ProjectToolResultSchema.parse({
    snapshotId: summary.id,
    manifestHash: summary.manifestHash,
    status: 'ERROR',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    scannedBytes: scannedBytesReserved,
    payload: { kind: 'error', code, message: message.slice(0, 512) },
  });
}

/** Same immutable proof in both runtimes; callers own persistence and settlement ordering. */
export function projectReadReceipt(
  identity: ProjectReadIdentity,
  resultArtifactHash: string,
): ProjectToolReceipt {
  return ProjectToolReceiptSchema.parse({
    version: 1,
    executorVersion: 'project-readonly-v1',
    requestId: identity.requestId,
    attemptId: identity.attemptId,
    argsHash: identity.argsHash,
    snapshotId: identity.summary.id,
    manifestHash: identity.summary.manifestHash,
    resultArtifactHash,
  });
}
