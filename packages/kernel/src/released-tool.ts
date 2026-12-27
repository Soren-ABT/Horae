import { randomUUID } from 'node:crypto';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import { KnowledgeToolResultSchema } from '../../contracts/src/knowledge.js';
import { WorkspaceToolResultSchema } from '../../contracts/src/workspace.js';
import { KnowledgeToolReceiptSchema } from '../../contracts/src/user-knowledge.js';
import {
  WorkspaceToolReceiptSchema,
  type ProjectToolDescriptor,
  type UserToolNextResult,
  type UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { KnowledgeToolDescriptor } from '../../contracts/src/user-knowledge.js';
import { executeWorkspaceTool } from '../../workspaces/src/index.js';
import { executeKnowledgeTool } from '../../knowledge/src/index.js';
import type { KernelClient, TaskView } from './index.js';
import {
  executeProjectRead,
  failedProjectRead,
  projectReadReceipt,
} from './project-read-protocol.js';

/** Executor/settler port only; release, admission and recovery stay with the actor. */
export type ReleasedToolClient = Pick<KernelClient, 'putArtifact' | 'view' | 'request'>;

/**
 * One released call, split into "do the work" and "settle the record".
 *
 * A single tool call is just both steps in a row. A batch (H-02) needs the
 * seam: the work of several calls may overlap, while the settlement of every
 * call stays in recorded order and never discards a sibling's result.
 */
export type ProjectExecutionPhase =
  'after-tool-release' | 'after-tool-read' | 'after-tool-artifact' | 'after-tool-settlement';

export interface ReleasedToolOptions {
  /** Trusted fault-test boundary; not a desktop or model parameter. */
  toolBarrier?: (phase: ProjectExecutionPhase, requestId: string) => Promise<void>;
  /** Aborted when this call's batch deadline lapses or the run is cancelled. */
  signal?: AbortSignal;
}

export type ReleasedToolFamily = 'project' | 'workspace' | 'knowledge';

/** One synchronous, immutable read can serve identical members of a released
 * lane. The caller owns this map for that lane only, never for the whole run. */
export type FrozenBatchReads = Map<
  string,
  ReturnType<typeof executeWorkspaceTool> | ReturnType<typeof executeProjectRead>
>;

function frozenReadKey(request: UserToolRequest, descriptor: ProjectToolDescriptor) {
  if (
    !/^(project|workspace)\.(read|list|search)$/.test(descriptor.call.name) ||
    descriptor.call.name !== request.call.name ||
    descriptor.argsHash !== request.argsHash ||
    request.state !== 'DISPATCHED' ||
    descriptor.requestId !== request.id ||
    descriptor.attemptId !== request.attemptId
  )
    return;
  return canonicalJson([
    request.taskId,
    request.sourceTurnId,
    request.sourceOperationId,
    request.inputVersion,
    request.contractVersion,
    request.authorizationVersion,
    request.ruleFingerprint ?? null,
    descriptor.summary.id,
    descriptor.summary.manifestHash,
    descriptor.workspace ?? null,
    descriptor.argsHash,
    descriptor.call,
  ]);
}

export interface ReleasedToolWork {
  readonly request: UserToolRequest;
  readonly descriptor: ProjectToolDescriptor | KnowledgeToolDescriptor;
  readonly family: ReleasedToolFamily;
  /** Parsed result envelope, ready to be hashed into a receipt. */
  readonly result: unknown;
}

/**
 * A failure before any receipt exists is still an observation the model owes.
 *
 * The envelope keeps the frozen bounds (no source conclusion, the reserved
 * scan accounted), so a failed call cannot masquerade as a successful empty
 * one and cannot return capacity to the task.
 */
export function failedToolResult(
  request: UserToolRequest,
  descriptor: ProjectToolDescriptor | KnowledgeToolDescriptor,
  code: string,
  message: string,
): unknown {
  if ('knowledge' in descriptor)
    return KnowledgeToolResultSchema.parse({
      collectionId: descriptor.knowledge.collectionId,
      generationHash: descriptor.knowledge.generationHash,
      status: 'ERROR',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      scannedBytes: request.scannedBytesReserved,
      sourceRefs: [],
      // The knowledge verifier accepts exactly this code for a failed service
      // call; a deadline is one more way the service failed to answer.
      payload: {
        kind: 'error',
        code: 'KNOWLEDGE_SERVICE_ERROR',
        message: message.slice(0, 512),
      },
    });
  if (!descriptor.workspace)
    return failedProjectRead(descriptor.summary, request.scannedBytesReserved, code, message);
  return WorkspaceToolResultSchema.parse({
    snapshotId: descriptor.summary.id,
    manifestHash: descriptor.summary.manifestHash,
    ...(descriptor.workspace
      ? { workspaceId: descriptor.workspace.id, revisionHash: descriptor.workspace.revisionHash }
      : {}),
    status: 'ERROR',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    scannedBytes: request.scannedBytesReserved,
    payload: { kind: 'error', code, message: message.slice(0, 512) },
  });
}

/** Runs the executor for one released call. Never throws for a tool failure. */
export async function prepareReleasedTool(
  _client: ReleasedToolClient,
  dataDir: string,
  issued: UserToolNextResult,
  options: ReleasedToolOptions = {},
  reads?: FrozenBatchReads,
): Promise<ReleasedToolWork> {
  const { descriptor, request } = issued;
  if (!issued.released || !descriptor || !request)
    throw new HoraeError('TOOL_NOT_RELEASED', 'Only a released call can be executed');
  if ('browser' in descriptor)
    throw new HoraeError('BROWSER_EXECUTOR_REQUIRED', 'Browser control runs on the desktop port');
  if ('webSearch' in descriptor)
    throw new HoraeError(
      'NET_SEARCH_EXECUTOR_REQUIRED',
      'Web search requires its own release port',
    );
  if ('mcp' in descriptor)
    throw new HoraeError('MCP_EXECUTOR_REQUIRED', 'Managed MCP requires its own release port');
  await options.toolBarrier?.('after-tool-release', request.id);
  // Only the batch has an outer cancellation settlement. A standalone
  // released call must still return its own observation to the actor.
  if (reads) options.signal?.throwIfAborted();
  if ('knowledge' in descriptor) {
    let result: unknown;
    try {
      result = KnowledgeToolResultSchema.parse(
        await executeKnowledgeTool(dataDir, descriptor.knowledge, descriptor.call, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(request.knowledgeRanking ? { ranking: request.knowledgeRanking } : {}),
        }),
      );
    } catch (error) {
      result = failedToolResult(
        request,
        descriptor,
        'KNOWLEDGE_SERVICE_ERROR',
        error instanceof HoraeError && error.code === 'TOOL_TIMEOUT'
          ? "The pinned read-only knowledge service did not answer before this call's deadline. No source conclusion can be inferred."
          : 'The pinned read-only knowledge service did not provide a valid result. No source conclusion can be inferred.',
      );
    }
    await options.toolBarrier?.('after-tool-read', request.id);
    return { request, descriptor, family: 'knowledge', result };
  }
  let result: unknown;
  try {
    const key = reads && frozenReadKey(request, descriptor);
    const cached = key ? reads?.get(key) : undefined;
    const observed =
      cached ??
      (descriptor.workspace
        ? WorkspaceToolResultSchema.parse(
            executeWorkspaceTool(dataDir, descriptor.workspace.revisionHash, descriptor.call),
          )
        : executeProjectRead(dataDir, descriptor.summary, descriptor.call));
    if (key && !cached && observed.status === 'OK') reads?.set(key, observed);
    result = observed;
  } catch {
    // Count the admitted scan bound when a read fails partway through. An error
    // must never look like a successful empty result or erase consumed capacity.
    result = failedToolResult(
      request,
      descriptor,
      descriptor.workspace ? 'WORKSPACE_ERROR' : 'SNAPSHOT_ERROR',
      'The frozen source evidence could not be processed.',
    );
  }
  await options.toolBarrier?.('after-tool-read', request.id);
  return {
    request,
    descriptor,
    family: descriptor.workspace ? 'workspace' : 'project',
    result,
  };
}

/** Writes the result, its receipt and then the settlement. Order is preserved. */
export async function settleReleasedTool(
  client: ReleasedToolClient,
  work: ReleasedToolWork,
  options: ReleasedToolOptions = {},
): Promise<TaskView> {
  const { request, descriptor, family, result } = work;
  const resultArtifact = await client.putArtifact(canonicalJson(result));
  if (
    family !==
    ('knowledge' in descriptor ? 'knowledge' : descriptor.workspace ? 'workspace' : 'project')
  )
    throw new HoraeError('TOOL_RECEIPT_MISMATCH', 'Descriptor and executor family disagree');
  const receipt =
    'knowledge' in descriptor
      ? KnowledgeToolReceiptSchema.parse({
          version: 1,
          executorVersion: 'builtin-knowledge-mcp-v1',
          requestId: descriptor.requestId,
          attemptId: descriptor.attemptId,
          argsHash: descriptor.argsHash,
          knowledge: descriptor.knowledge,
          resultArtifactHash: resultArtifact.hash,
        })
      : !descriptor.workspace
        ? projectReadReceipt(descriptor, resultArtifact.hash)
        : WorkspaceToolReceiptSchema.parse({
            version: 1,
            requestId: descriptor.requestId,
            attemptId: descriptor.attemptId,
            argsHash: descriptor.argsHash,
            snapshotId: descriptor.summary.id,
            manifestHash: descriptor.summary.manifestHash,
            executorVersion: 'workspace-v1',
            workspaceId: descriptor.workspace.id,
            revisionHash: descriptor.workspace.revisionHash,
            resultArtifactHash: resultArtifact.hash,
          });
  const artifact = await client.putArtifact(canonicalJson(receipt));
  await options.toolBarrier?.('after-tool-artifact', request.id);
  // A concurrent input change can advance ownerEpoch. The actor allows archival
  // settlement of an old issued request, while fencing current task progress.
  for (let retry = 0; ; retry++) {
    const current = await client.view(request.taskId);
    try {
      const settled = await client.request<TaskView>('user.toolResult', {
        id: randomUUID(),
        taskId: request.taskId,
        ownerEpoch: current.task.ownerEpoch,
        requestId: request.id,
        receiptArtifactHash: artifact.hash,
      });
      await options.toolBarrier?.('after-tool-settlement', request.id);
      return settled;
    } catch (error) {
      if (
        retry === 0 &&
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'STALE_OWNER'
      )
        continue;
      throw error;
    }
  }
}

/**
 * Settles a call that produced no result: its own failure, or its own deadline.
 * The siblings are untouched; this request alone turns FAILED.
 */
export async function settleFailedTool(
  client: ReleasedToolClient,
  issued: UserToolNextResult,
  code: string,
  message: string,
  options: ReleasedToolOptions = {},
): Promise<TaskView> {
  const { descriptor, request } = issued;
  if (
    !descriptor ||
    !request ||
    'browser' in descriptor ||
    'webSearch' in descriptor ||
    'mcp' in descriptor
  )
    return issued.view;
  return settleReleasedTool(
    client,
    {
      request,
      descriptor,
      family:
        'knowledge' in descriptor ? 'knowledge' : descriptor.workspace ? 'workspace' : 'project',
      result: failedToolResult(request, descriptor, code, message),
    },
    options,
  );
}
