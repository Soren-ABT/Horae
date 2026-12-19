import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ProcedureValidationResultSchema } from './procedures.js';
import { ObjectRefSchema } from './objects.js';
import {
  ExecutionRequestSchema,
  ExecutionProbeSchema,
  type ExecutionProbe,
  type ExecutionHandle,
  type PreparedExecution,
  type ExecutionOutput,
  type ExecutionObservation,
} from './execution.js';
import { WorkspaceToolResultSchema } from './workspace.js';

const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@-]+$/);
const Revision = z.number().int().min(1);
const Ref = { taskId: Id, expectedRevision: Revision };
export const WorkspaceRunToolSchema = z.strictObject({
  name: z.literal('workspace.run'),
  arguments: z
    .strictObject({
      argv: ExecutionRequestSchema.shape.argv,
      cwdRelative: ExecutionRequestSchema.shape.cwdRelative,
      timeoutMs: ExecutionRequestSchema.shape.timeoutMs,
      expectedRevisionHash: Hash,
      exportPaths: ExecutionRequestSchema.shape.exportPaths,
      programBroker: ExecutionRequestSchema.shape.programBroker,
    })
    .refine((v) => v.argv.reduce((n, a) => n + new TextEncoder().encode(a).length, 0) <= 32768),
});
export type WorkspaceRunTool = z.infer<typeof WorkspaceRunToolSchema>;
export const WorkspaceLogToolSchema = z.strictObject({
  name: z.literal('workspace.log'),
  arguments: z.strictObject({
    jobId: Id,
    stream: z.enum(['stdout', 'stderr']),
    offsetBytes: z.number().int().nonnegative().default(0),
    maxBytes: z.number().int().min(1).max(4096).default(4096),
  }),
});
export type WorkspaceLogTool = z.infer<typeof WorkspaceLogToolSchema>;
const ExecutionErrorPayloadSchema = z.strictObject({
  kind: z.literal('error'),
  code: z.string().min(1).max(80),
  message: z.string().max(512),
  userFeedback: z.string().max(2048).optional(),
});
export const ExecutionRequestErrorResultSchema = z
  .strictObject({
    ...WorkspaceToolResultSchema.shape,
    status: z.enum(['INVALID_REQUEST', 'CONFLICT']),
    payload: ExecutionErrorPayloadSchema,
  })
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).length <= 32768);
export const WorkspaceLogToolResultSchema = z
  .strictObject({
    ...WorkspaceToolResultSchema.shape,
    status: z.enum(['OK', 'NOT_FOUND', 'INVALID_REQUEST']),
    payload: z.discriminatedUnion('kind', [
      ExecutionErrorPayloadSchema,
      z.strictObject({
        kind: z.literal('execution_log'),
        jobId: Id,
        stream: z.enum(['stdout', 'stderr']),
        sourceWorkspaceRevisionHash: Hash,
        sourceInputVersion: Revision,
        sourceContractVersion: Revision,
        sourceAuthorizationVersion: Revision,
        artifactHash: Hash,
        offsetBytes: z.number().int().nonnegative(),
        bytesRead: z.number().int().min(0).max(4096),
        totalBytes: z.number().int().min(0).max(1048576),
        content: z.string(),
        nextOffsetBytes: z.number().int().nonnegative().nullable(),
        encoding: z.literal('utf8-replacement'),
        truncated: z.boolean(),
        completeness: z.literal('NOT_PROVEN'),
      }),
    ]),
  })
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).length <= 32768);
export type WorkspaceLogToolResult = z.infer<typeof WorkspaceLogToolResultSchema>;
export const EnableUserExecutionInputSchema = z.strictObject({
  ...Ref,
  environmentId: Id,
  environmentRevision: Revision,
});
export const RevokeUserExecutionInputSchema = z.strictObject({
  ...Ref,
  expectedAuthorizationVersion: Revision,
});
export const GetUserExecutionsInputSchema = z.strictObject({
  taskId: Id,
  afterJobId: Id.optional(),
  limit: z.number().int().min(1).max(20).default(20),
});
export const CancelUserExecutionInputSchema = z.strictObject({ ...Ref, jobId: Id });
export const ReconcileUserExecutionInputSchema = z.strictObject({
  taskId: Id,
  jobId: Id.optional(),
});
export const GetExecutionLogInputSchema = z.strictObject({
  taskId: Id,
  jobId: Id,
  stream: z.enum(['stdout', 'stderr']),
  offsetBytes: z.number().int().nonnegative().default(0),
  maxBytes: z.number().int().min(1).max(16384).default(16384),
});
export const ExecutionEnvironmentInputSchema = ExecutionProbeSchema;
export interface UserExecutionGrant {
  taskId: string;
  environmentId: string;
  environmentRevision: number;
  environmentHash: string;
  environment?: import('./execution.js').ExecutionEnvironment;
  authorizationVersion: number;
  state: 'ACTIVE' | 'REVOKED';
}
export type ExecutionActionKind = 'PREPARE' | 'START' | 'INSPECT' | 'STOP' | 'COLLECT' | 'CLEANUP';
export interface ExecutionJob {
  launchAuthorization?: {
    source: 'SANDBOX' | 'APPROVAL';
    permissionRevision: number;
    ruleFingerprint: string;
  };
  originRuntime?: import('./runtime.js').RuntimeRef;
  consumer?: import('./runtime.js').RuntimeConsumer;
  id: string;
  taskId: string;
  toolRequestId: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  workspaceId: string;
  workspaceRevisionHash: string;
  environmentId: string;
  environmentRevision: number;
  descriptor: PreparedExecution;
  handle: ExecutionHandle | null;
  state:
    | 'PREPARED'
    | 'PREPARING'
    | 'READY'
    | 'STARTING'
    | 'RUNNING'
    | 'EXITED'
    | 'COLLECTED'
    | 'UNKNOWN'
    | 'CLEANED';
  action: { id: string; kind: ExecutionActionKind } | null;
  startReleased: boolean;
  stopRequested: boolean;
  reason: string | null;
  outcome: 'EXITED' | 'CANCELLED' | 'ENVIRONMENT_UNAVAILABLE' | 'HARNESS_ERROR' | null;
  observation: ExecutionObservation | null;
  output: ExecutionOutput | null;
  resultArtifactHash: string | null;
  createdAt: string;
  updatedAt: string;
  deadlineAt: string | null;
  timeoutMs: number;
}
export interface UserExecutionBudget {
  jobsAllocated: number;
  timeMsUsed: number;
  timeMsReserved: number;
}
export interface UserExecutionsView {
  grant: UserExecutionGrant | null;
  jobs: Array<
    Omit<ExecutionJob, 'descriptor'> & { descriptor: Omit<PreparedExecution, 'inputEntries'> }
  >;
  budget: UserExecutionBudget;
  totalJobs: number;
  nextAfterJobId: string | null;
  hasMore: boolean;
  allowedActions: { enable: boolean; revoke: boolean; cancel: boolean; reconcile: boolean };
}
export interface ExecutionLogPage {
  encoding: 'utf8-replacement';
  jobId: string;
  stream: 'stdout' | 'stderr';
  artifactHash: string;
  offsetBytes: number;
  bytesRead: number;
  totalBytes: number;
  content: string;
  nextOffsetBytes: number | null;
  truncated: boolean;
  completeness: 'NOT_PROVEN';
}

const requestIdentity = { requestId: Id };
export const SessionExecutionCommandSchema = z.discriminatedUnion('action', [
  GetUserExecutionsInputSchema.omit({ taskId: true }).extend({ action: z.literal('list') }),
  GetExecutionLogInputSchema.omit({ taskId: true }).extend({ action: z.literal('log') }),
  z.strictObject({
    action: z.literal('workspace'),
    expectedRevision: Revision,
    ...requestIdentity,
  }),
  EnableUserExecutionInputSchema.omit({ taskId: true }).extend({
    action: z.literal('enable'),
    ...requestIdentity,
  }),
  RevokeUserExecutionInputSchema.omit({ taskId: true }).extend({
    action: z.literal('revoke'),
    ...requestIdentity,
  }),
  CancelUserExecutionInputSchema.omit({ taskId: true }).extend({
    action: z.literal('cancel'),
    ...requestIdentity,
  }),
  ReconcileUserExecutionInputSchema.omit({ taskId: true }).extend({
    action: z.literal('reconcile'),
    ...requestIdentity,
  }),
]);
export type SessionExecutionCommand = z.input<typeof SessionExecutionCommandSchema>;
export type SessionExecutionReply<C extends SessionExecutionCommand> = C['action'] extends 'log'
  ? ExecutionLogPage
  : UserExecutionsView;
export interface ExecutionActionRelease {
  released: boolean;
  job: ExecutionJob;
  action: ExecutionJob['action'];
  descriptor: PreparedExecution;
  handle: ExecutionHandle | null;
}
export const ExecutionClaimInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  jobId: Id,
  reconcile: z.boolean().default(false),
});
export const ExecutionObserveInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  ownerEpoch: Revision,
  jobId: Id,
  actionId: Id,
  resultArtifactHash: Hash,
});
export const ExecutionToolResultSchema = z
  .strictObject({
    ...WorkspaceToolResultSchema.shape,
    status: z.enum(['OK', 'ERROR', 'ENVIRONMENT_UNAVAILABLE', 'CANCELLED']),
    payload: z.strictObject({
      kind: z.literal('execution'),
      procedureValidation: ProcedureValidationResultSchema.optional(),
      artifactManifestHash: Hash.optional(),
      artifactCompleteness: z
        .enum(['NOT_PROVEN', 'OUTPUTS_VERIFIED', 'OUTPUT_INCOMPLETE'])
        .optional(),
      objects: z.array(ObjectRefSchema).max(32).optional(),
      objectCount: z.number().int().min(0).max(5000).optional(),
      batchValidation: z
        .strictObject({
          requestId: Id,
          jobId: Id,
          artifactManifestHash: Hash,
          status: z.enum(['PASS', 'ITEM_ERRORS', 'FAIL']),
          reason: z.string().max(512),
        })
        .nullable()
        .optional(),
      jobId: Id,
      outcome: z.enum(['EXITED', 'CANCELLED', 'ENVIRONMENT_UNAVAILABLE', 'HARNESS_ERROR']),
      exitCode: z.number().int().nullable(),
      stdoutHash: Hash.nullable(),
      stderrHash: Hash.nullable(),
      stdout: z.string().max(8192),
      stderr: z.string().max(8192),
      truncated: z.boolean(),
      completeness: z.literal('NOT_PROVEN'),
    }),
  })
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).length <= 32768);
export type ExecutionToolResult = z.infer<typeof ExecutionToolResultSchema>;
export type { ExecutionProbe };
