import { type DelegateToolCall } from './subagent.js';
import { ObjectToolCallSchema } from './objects.js';
import { z } from 'zod';
import { EvidenceToolCallSchema } from './evidence-view.js';
import { ResearchToolCallSchema } from './research.js';
import {
  ResearchBindingSchema,
  type ResearchBinding,
  type ResearchToolResult,
} from './research-tool.js';
import {
  KnowledgeBindingSchema,
  type KnowledgeRanking,
  type KnowledgeToolCall,
  type KnowledgeToolResult,
  type KnowledgeBinding,
} from './knowledge.js';
import type { KnowledgeToolDescriptor } from './user-knowledge.js';
import {
  type WorkspaceRunTool,
  type WorkspaceLogTool,
  type ExecutionToolResult,
} from './user-execution.js';
import { type WorkspaceToolCall, type WorkspaceToolResult } from './workspace.js';
import type { TaskView } from './task-view.js';
import {
  type ProjectToolCall,
  type ProjectToolResult,
  type ProjectSnapshotSummary,
} from './project.js';
import {
  BrowserToolReceiptSchema,
  type BrowserToolCall,
  type BrowserToolDescriptor,
  type BrowserToolResult,
} from './browser.js';
import { Id, Revision, Hash } from './user-task-shared.js';
import { McpTaskBindingSchema, type McpTaskBinding } from './mcp-registry.js';
import {
  McpToolReceiptSchema,
  type McpToolCall,
  type McpToolDescriptor,
  type McpToolResult,
} from './mcp-tool.js';
import {
  WebSearchReceiptSchema,
  type WebSearchToolCall,
  type WebSearchToolDescriptor,
  type WebSearchToolResult,
} from './web-search.js';

export interface UserToolBudget {
  callsAllocated: number;
  resultBytesUsed: number;
  resultBytesReserved: number;
  scannedBytesUsed: number;
  scannedBytesReserved: number;
}

export interface UserToolRequest {
  originRuntime?: import('./runtime.js').RuntimeRef;
  consumer?: import('./runtime.js').RuntimeConsumer;
  batchIndex?: number;
  ruleFingerprint?: string;
  id: string;
  taskId: string;
  sourceTurnId: string;
  sourceOperationId: string;
  sourceProposalHash: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  snapshotId: string;
  manifestHash: string;
  capabilityManifestHash: string;
  call:
    | ProjectToolCall
    | WorkspaceToolCall
    | WorkspaceRunTool
    | WorkspaceLogTool
    | KnowledgeToolCall
    | z.infer<typeof ResearchToolCallSchema>
    | z.infer<typeof EvidenceToolCallSchema>
    | z.infer<typeof ObjectToolCallSchema>
    | BrowserToolCall
    | WebSearchToolCall
    | McpToolCall
    | DelegateToolCall;
  webSearchRevision?: number;
  mcpBinding?: McpTaskBinding;
  knowledge?: KnowledgeBinding;
  /** Frozen on release. Older requests replay the generation's original scoring. */
  knowledgeRanking?: KnowledgeRanking;
  research?: ResearchBinding;
  executionJobId?: string;
  workspaceId?: string;
  revisionHash?: string;
  writtenBytesReserved?: number;
  argsHash: string;
  state:
    'QUEUED' | 'DISPATCHED' | 'RECOVERY_REQUIRED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'STALE';
  reason: string | null;
  attemptId: string | null;
  attempt: number;
  /**
   * When the request was released to the executor and when its receipt landed.
   *
   * Optional because records written before this field existed have neither;
   * the activity stream then reports `durationMs: null` instead of inventing a
   * start time. Both are ISO strings, not numbers, because nothing sorts or
   * filters on them — the ordering comes from their position in the list.
   */
  dispatchedAt?: string;
  settledAt?: string;
  resultBytesReserved: number;
  scannedBytesReserved: number;
  resultArtifactHash: string | null;
  receiptArtifactHash: string | null;
  resultStatus:
    | ProjectToolResult['status']
    | WorkspaceToolResult['status']
    | ExecutionToolResult['status']
    | KnowledgeToolResult['status']
    | ResearchToolResult['status']
    | BrowserToolResult['status']
    | WebSearchToolResult['status']
    | McpToolResult['status']
    | null;
  consumedByTurn: string | null;
}

/** Human-facing scope summary, never an actor replay or a full-document authority binding. */
export type UserToolRequestView = Omit<UserToolRequest, 'knowledge' | 'call'> & {
  /**
   * Browser calls are intentionally excluded from this view. They still appear
   * in events and the activity stream, but this projection feeds a renderer
   * tool-receipt table whose label map predates the browser; keeping the two
   * shapes apart avoids inventing a label or changing the renderer.
   */
  call: Exclude<UserToolRequest['call'], BrowserToolCall | DelegateToolCall>;
  knowledge?: Omit<KnowledgeBinding, 'documentIds'> & {
    documentScopeHash?: string;
    documentCount?: number;
  };
};

export interface ProjectToolDescriptor {
  requestId: string;
  attemptId: string;
  argsHash: string;
  summary: ProjectSnapshotSummary;
  call: ProjectToolCall | WorkspaceToolCall | WorkspaceRunTool | WorkspaceLogTool;
  executionJobId?: string;
  workspace?: { id: string; revisionHash: string };
}

export interface UserToolNextResult {
  subagent?: import('./subagent.js').SubagentRecord;
  view: TaskView;
  released: boolean;
  request: UserToolRequest | null;
  descriptor:
    | ProjectToolDescriptor
    | KnowledgeToolDescriptor
    | BrowserToolDescriptor
    | WebSearchToolDescriptor
    | McpToolDescriptor
    | null;
  /** Locally completed research tools do not require an external descriptor. */
  result?: ResearchToolResult;
}

export const UserToolNextInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  scope: z
    .strictObject({ planId: Id, scopeId: Id, scopeEpoch: Revision, requestId: Id })
    .optional(),
  /**
   * Release exactly this request instead of the first queued one.
   *
   * A batch lane names its members up front so the caller can release them in
   * recorded order; the actor still re-checks currency and state, so targeting
   * an id can never widen what the request would have been allowed to do.
   */
  requestId: Id.optional(),
});

export const UserToolRecoverInputSchema = UserToolNextInputSchema.extend({ requestId: Id });

export const UserToolResultInputSchema = UserToolRecoverInputSchema.extend({
  receiptArtifactHash: Hash,
});

/**
 * How a call may share a batch lane (H-02 reads this declaration).
 *
 * - `read`: no effect, so it cannot observe another read and may run beside it;
 * - `write`: an effect on a named resource; its order against other effects is
 *   part of the request, so it never shares a lane;
 * - `exclusive`: an effect that owns the whole resource (executions, browser).
 */
export const ToolBatchConcurrencySchema = z.enum(['read', 'write', 'exclusive']);

export type ToolBatchConcurrency = z.infer<typeof ToolBatchConcurrencySchema>;

/** One call the actor released for the lane, in recorded batch order. */
export interface UserToolBatchMember {
  requestId: string;
  batchIndex: number;
  name: string;
  concurrency: ToolBatchConcurrency;
  /** Deadline for this call alone: a lapse fails nobody else in the lane. */
  timeoutMs: number;
  /** The resource this call would serialize on, if it has one. */
  serialKey: string | null;
}

export interface UserToolBatchHeld {
  requestId: string;
  batchIndex: number;
  name: string;
  concurrency: ToolBatchConcurrency;
  /**
   * AWAITS_EFFECT: an earlier call in this batch changes state, so a later read
   * could observe it; LANE_FULL: the read lane already holds its maximum;
   * ACTOR_LOCAL: the actor settles that tool inside its own transaction.
   */
  reason: 'AWAITS_EFFECT' | 'LANE_FULL' | 'ACTOR_LOCAL';
}

/**
 * The next set of calls one batch may release together.
 *
 * It is a plan over recorded requests, not a grant: the actor re-checks every
 * member at release time, so a stale plan can only release less, never more.
 */
export interface UserToolBatchPlan {
  /** The native turn whose batch this lane belongs to; null when nothing is queued. */
  sourceTurnId: string | null;
  sourceOperationId: string | null;
  /** PARALLEL_READS when the head is a read; SERIAL when an effect must go alone. */
  lane: 'PARALLEL_READS' | 'SERIAL';
  /** Why the lane has this shape, in the actor's words, for the audit trail. */
  reason: string;
  members: UserToolBatchMember[];
  held: UserToolBatchHeld[];
}

export const UserToolBatchInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
});

export const ProjectToolReceiptSchema = z.strictObject({
  version: z.literal(1),
  requestId: Id,
  attemptId: Id,
  argsHash: Hash,
  snapshotId: Id,
  manifestHash: Hash,
  resultArtifactHash: Hash,
  executorVersion: z.literal('project-readonly-v1'),
});

export type ProjectToolReceipt = z.infer<typeof ProjectToolReceiptSchema>;

export const WorkspaceToolReceiptSchema = ProjectToolReceiptSchema.extend({
  executorVersion: z.literal('workspace-v1'),
  workspaceId: Id,
  revisionHash: Hash,
});

export const UserToolReceiptSchema = z.union([
  ProjectToolReceiptSchema,
  WorkspaceToolReceiptSchema,
  BrowserToolReceiptSchema,
  WebSearchReceiptSchema,
  McpToolReceiptSchema,
]);

export const ToolCapabilityManifestSchema = z.strictObject({
  version: z.literal(1),
  policyVersion: z.enum(['project-readonly-v1', 'user-tools-v2']),
  taskId: Id,
  turnId: Id,
  inputVersion: Revision,
  contractVersion: Revision,
  authorizationVersion: Revision,
  ruleFingerprint: Hash.optional(),
  snapshotId: Id.nullable(),
  manifestHash: Hash.nullable(),
  allowedTools: z
    .array(
      z.enum([
        'project.list',
        'project.read',
        'project.search',
        'workspace.list',
        'workspace.read',
        'workspace.search',
        'workspace.edit',
        'workspace.run',
        'workspace.log',
        'knowledge.search',
        'knowledge.read',
        'research.read',
        'research.propose',
        'research.patch',
        'research.check',
        'tools.discover',
        'context.inspect',
        'objects.list',
        'objects.read',
        'objects.assess',
        'objects.transform',
        'procedures.read',
        'procedures.apply',
        'research.view.read',
        'research.patch.propose',
        'browser.control',
        'net.search',
        'mcp.catalog',
        'mcp.call',
        'agent.delegate',
      ]),
    )
    .max(32),
  knowledge: KnowledgeBindingSchema.nullable().default(null),
  knowledgeBindings: z.array(KnowledgeBindingSchema).max(512).optional(),
  research: ResearchBindingSchema.nullable().optional(),
  webSearchRevision: Revision.optional(),
  mcpBindings: z.array(McpTaskBindingSchema).optional(),
  workspaceId: Id.nullable().default(null),
  revisionHash: Hash.nullable().default(null),
  schemaHash: Hash,
  surfaceHash: Hash.optional(),
  advertisedTools: z.array(z.string()).max(32).optional(),
  remainingCalls: z.number().int().min(0),
  remainingResultBytes: z.number().int().min(0),
  remainingScannedBytes: z.number().int().min(0),
});

export type ToolCapabilityManifest = z.infer<typeof ToolCapabilityManifestSchema>;
