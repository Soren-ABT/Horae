import { WireIdentifierSchema as Id, Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';

const Revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const RuntimeRefSchema = z
  .strictObject({
    taskId: Id,
    architecture: z.enum(['SINGLE', 'ULTRA']),
    implementationVersion: z.enum(['single-v1', 'ultra-v1']),
    generation: Revision,
  })
  .refine(
    (v) => v.implementationVersion === (v.architecture === 'SINGLE' ? 'single-v1' : 'ultra-v1'),
    'Architecture and implementation version differ',
  );
export type RuntimeRef = z.infer<typeof RuntimeRefSchema>;
export const RuntimeConsumerSchema = z.strictObject({
  taskId: Id,
  runId: Id,
  scopeId: Id.nullable(),
  workUnitId: Id.nullable(),
});
export type RuntimeConsumer = z.infer<typeof RuntimeConsumerSchema>;
export const TaskRuntimeBindingSchema = RuntimeRefSchema.safeExtend({
  revision: Revision,
  controllerStateId: Id,
  resourcesSnapshotId: z.string().min(1).max(128),
  policyArtifactHash: Hash,
  migrationId: Id.nullable(),
});
export type TaskRuntimeBinding = z.infer<typeof TaskRuntimeBindingSchema>;
const ControlRef = {
  commandId: Id,
  runtime: RuntimeRefSchema,
  expectedTaskRevision: Revision,
  expectedBindingRevision: Revision,
};
export const RuntimeControlCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    ...ControlRef,
    action: z.literal('start'),
    maxSteps: z.number().int().min(1).max(200),
  }),
  z.strictObject({ ...ControlRef, action: z.literal('pause') }),
  z.strictObject({ ...ControlRef, action: z.literal('resume'), runId: Id }),
  z.strictObject({ ...ControlRef, action: z.literal('cancel') }),
  z.strictObject({
    ...ControlRef,
    action: z.literal('switch_architecture'),
    target: z.enum(['SINGLE', 'ULTRA']),
    modelEntryId: Id.optional(),
  }),
  z.strictObject({ ...ControlRef, action: z.literal('cancel_architecture_switch') }),
]);
export type RuntimeControlCommand = z.infer<typeof RuntimeControlCommandSchema>;
export const RuntimeArchitectureControlSchema = z.union([
  RuntimeControlCommandSchema.options[4],
  RuntimeControlCommandSchema.options[5],
]);
export interface RuntimeArchitectureSwitch {
  id: string;
  taskId: string;
  source: RuntimeRef;
  target: 'SINGLE' | 'ULTRA';
  state: 'DRAINING' | 'BLOCKED' | 'COMMITTED' | 'CANCELLED';
  reason: string | null;
  requestedAt: number;
  sourceOwnerEpoch: number;
  hostOwnerEpoch: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  sourceRunId: string | null;
  resume: boolean;
  routeId: string;
  snapshotHash: string;
  policyHash: string;
  handoffHash: string | null;
}
export const SinglePhaseSchema = z.enum([
  'READY',
  'MODEL_WAIT',
  'TOOL_WAIT',
  'CONTEXT_WAIT',
  'VERIFY_WAIT',
  'REVIEW_WAIT',
  'PAUSING',
  'PAUSED',
  'BLOCKED',
  'COMPLETED',
  'CANCELLED',
]);
export const TeamPhaseSchema = z.enum([
  'READY',
  'DISPATCHING',
  'WAITING',
  'INTEGRATING',
  'VERIFYING',
  'REVIEW_WAIT',
  'PAUSING',
  'PAUSED',
  'BLOCKED',
  'COMPLETED',
  'CANCELLED',
]);
export interface SingleRuntimeState {
  reasoningWorkUnitId?: string | null;
  taskId: string;
  revision: number;
  phase: z.infer<typeof SinglePhaseSchema>;
  resumePhase: z.infer<typeof SinglePhaseSchema> | null;
  runId: string | null;
  sessionId: string | null;
  contextViewId: string | null;
  pendingActionIds: string[];
  incumbentCandidateId: string | null;
  lastEventSequence: number;
}
export interface UltraRuntimeState {
  reasoningWorkUnitId?: string | null;
  contextViewId?: string;
  taskId: string;
  revision: number;
  teamPhase: z.infer<typeof TeamPhaseSchema>;
  resumePhase: z.infer<typeof TeamPhaseSchema> | null;
  runId: string | null;
  commanderSessionId: string | null;
  planId: string | null;
  dispatchIntentIds: string[];
  integrationCandidateIds: string[];
  lastEventSequence: number;
}
export interface RuntimeProjection {
  architectureSwitch?: RuntimeArchitectureSwitch;
  binding: TaskRuntimeBinding;
  state: SingleRuntimeState | UltraRuntimeState;
  contextManagement?: {
    auxiliaryCalls?: number;
    active: boolean;
    calls: number;
    readBytes: number;
    spent: number;
    unit: 'modelCalls' | 'microUSD' | 'fixture';
    jobs: Array<{
      id: string;
      scopeId: string | null;
      state: string;
      reason: string | null;
      calls: number;
      readBytes: number;
      sourceCount: number;
      proposalHash: string | null;
    }>;
  };
  reading?: Array<{
    id: string;
    documentId: string;
    scopeId: string | null;
    consumer: string;
    deliveredBytes: number;
    totalBytes: number;
    coverageComplete: boolean;
    analysisReportedComplete: boolean;
    allPagesHaveText: boolean;
  }>;
  readingPlans?: Array<{
    id: string;
    documentId: string;
    scopeId: string | null;
    state: string;
    total: number;
    delivered: number;
    analyzed: number;
    unresolved: number;
    reason: string | null;
  }>;
  semanticIndexes?: Array<{
    id: string;
    state: string;
    blocks: number;
    indexedBytes: number;
    calls: number;
    spent: number;
    unit: 'modelCalls' | 'microUSD' | 'fixture';
    elapsedMs: number;
  }>;
}
