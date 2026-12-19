import { z } from 'zod';
import { FrontierSchema } from '../../contracts/src/index.js';
import { WorkspaceRootSchema } from '../../contracts/src/workspace.js';
import { PermissionModeSchema } from '../../contracts/src/sandbox.js';
import { ScheduledNoticeSchema } from '../../contracts/src/scheduled-task.js';
import { LifecycleStageSchema } from '../../contracts/src/extensions.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';
import { retainedCommitDetail as commitDetail } from './retention-commit.js';
import { projectRecordRetentionPolicy } from './retention-execution-project.js';
import { EXECUTION_EXTRA_EVENT_TYPES } from './retention-execution-events-extra.js';

const basicCommit: Record<string, z.ZodType> = {
  TaskCreated: z.strictObject({
    source: z.literal('trusted-cli'),
    mode: z.enum(['coding', 'research', 'reasoning', 'general']),
  }),
  OwnerClaimed: z.strictObject({ source: z.literal('trusted-cli') }),
  ContractRevised: z.strictObject({
    source: z.literal('trusted-cli'),
    priorEvidenceRetained: z.literal(true),
  }),
  AuthorizationChanged: z.strictObject({ source: z.literal('trusted-cli') }),
  CheckpointSaved: z.strictObject({ frontier: FrontierSchema }),
  AdmissionDenied: z.strictObject({ reason: Text.nullable(), operationId: Id }),
  OperationAdmitted: z.strictObject({ operationId: Id, reserve: Count }),
  OperationReleased: z.strictObject({ operationId: Id }),
  EvidenceChecked: z.strictObject({
    receiptId: Id,
    status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR']),
    operationId: Id,
  }),
  TaskAccepted: z.strictObject({ receiptIds: z.array(Id), adjudicator: z.literal('kernel-g0-v1') }),
  ClusterConfigured: z.strictObject({ planId: Id }),
  ClusterActionCommitted: z.strictObject({ actionId: Id, kind: Text, scopeId: Id }),
  ClusterProposalRecorded: z.strictObject({ scopeId: Id, turnId: Id, kind: Text }),
  ClusterResultAccounted: z.strictObject({
    operationId: Id,
    rootRunId: Id.nullable(),
    rootRunState: z.enum(['ACTIVE', 'PAUSING', 'PAUSED', 'STOPPED']).nullable(),
  }),
  UserWorkspaceRevoked: z.strictObject({ workspaceId: Id }),
  CancellationRequested: z.strictObject({ externalQuiescence: z.boolean() }),
  UserScheduleCreated: z.strictObject({ intervalMinutes: Count, maxRuns: Count }),
  UserScheduleCancelled: z.strictObject({}),
  UserExecutionEnabled: z.strictObject({ environmentId: Id }),
  UserExecutionRevoked: z.strictObject({}),
  UserExecutionCancellationRequested: z.strictObject({ jobId: Id }),
  UserExecutionStateChanged: z.strictObject({ jobId: Id, state: Text }),
  UserHostExecutionEnabled: z.strictObject({ rootPath: Text }),
  UserHostExecutionRevoked: z.strictObject({}),
  UserNetworkEnabled: z.strictObject({ domains: z.array(Text) }),
  UserNetworkRevoked: z.strictObject({}),
  WebSearchProfileChanged: z.strictObject({
    revision: z.number().int().positive(),
    configured: z.boolean(),
  }),
  McpServerStateChanged: z.strictObject({
    serverId: Id,
    revision: z.number().int().positive(),
    status: z.enum(['UNVERIFIED', 'READY', 'AUTH_REQUIRED', 'UNREACHABLE', 'STALE', 'DISABLED']),
    catalogHash: Hash.nullable(),
  }),
  McpGrantChanged: z.strictObject({
    serverId: Id,
    revision: z.number().int().positive(),
    status: z.enum(['ACTIVE', 'REVOKED']),
  }),
  McpAppToolReleased: z.strictObject({
    actionId: Id,
    taskId: Id,
    appId: Id,
    sourceRequestId: Id,
    serverId: Id,
    catalogHash: Hash,
    grantRevision: Count,
    tool: Text,
    argsDigest: Hash,
    status: z.literal('RELEASED'),
  }),
  McpAppToolSettled: z.strictObject({
    actionId: Id,
    status: z.enum(['SUCCEEDED', 'FAILED']),
    resultDigest: Hash.nullable(),
  }),
  PluginCatalogChanged: z.strictObject({ catalogId: Id, revision: Count, catalogHash: Hash }),
  PluginLockChanged: z.strictObject({
    pluginId: Id,
    projectId: Id.nullable(),
    revision: Count,
    enabled: z.boolean(),
    packageHash: Hash.nullable(),
  }),
  SkillActivationChanged: z.strictObject({
    revision: Count,
    name: Text.nullable(),
    contentHash: Hash.nullable(),
  }),
  SkillCandidateChanged: z.strictObject({
    id: Id,
    name: Text,
    artifactHash: Hash,
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CONFLICTED']),
  }),
  PluginHookObserved: z.strictObject({
    id: Hash,
    stage: LifecycleStageSchema,
    pluginId: Id,
    hook: Id,
    requestId: Id.nullable(),
    status: z.enum(['CONTINUED', 'VETOED', 'FAILED', 'TIMED_OUT']),
  }),
  VideoInputStaged: z.strictObject({ inputVersion: Count, artifactHash: Hash, frameCount: Count }),
};
const directMetadata: Record<string, z.ZodType> = {
  PaperSearchCompleted: z.strictObject({ searchId: Id, turnId: Id, count: Count }),
  PaperSearchReviewed: z.strictObject({ searchId: Id }),
  PaperSavedToLibrary: z.strictObject({ searchId: Id, ordinal: Count, collectionId: Id }),
  PaperPdfSaved: z.strictObject({ searchId: Id, ordinal: Count }),
  WorkDecisionRecorded: z.strictObject({ operationId: Id, scopeId: Id.nullable() }),
  NavigationProjectCreated: z.strictObject({ projectId: Id, revision: Count }),
  NavigationProjectUpdated: z.strictObject({ projectId: Id, revision: Count }),
  NavigationProjectDeleted: z.strictObject({ projectId: Id, revision: Count }),
  RunPresetDeleted: z.strictObject({ presetId: Id }),
  NavigationPreferencesUpdated: z.strictObject({ revision: Count, defaultPresetId: Id.nullable() }),
  ConversationOrganized: z.strictObject({ taskId: Id, revision: Count }),
  ConversationAttached: z.strictObject({
    taskId: Id,
    projectId: Id.nullable(),
    presetId: Id.nullable(),
    presetRevision: Count.nullable(),
  }),
  ApprovalPolicyConfigured: z.strictObject({
    mode: z.enum(['ASK', 'AUTO']),
    policyRevision: Count,
  }),
  ApprovalInvalidated: z.strictObject({ approvalId: Id, reason: Text }),
  ApprovalTimedOut: z.strictObject({ approvalId: Id, waitedMs: Count }),
  ApprovalRequested: z.strictObject({
    approvalId: Id,
    actionId: Id,
    tool: Text,
    scopeId: Id,
    argsHash: Hash,
  }),
  ApprovalEffectReleased: z.strictObject({
    approvalId: Id,
    actionId: Id,
    policyRevision: Count,
    mode: z.enum(['ASK', 'AUTO']),
  }),
  ApprovalDecided: z.strictObject({
    approvalId: Id,
    decision: z.enum(['APPROVE', 'DENY']),
    reviewId: Id.optional(),
  }),
  ApprovalRunResumed: z.strictObject({
    approvalId: Id,
    runId: Id,
    state: z.enum(['ACTIVE', 'PAUSING', 'PAUSED', 'STOPPED']),
  }),
  PermissionStateChanged: z.strictObject({
    from: z.strictObject({ mode: PermissionModeSchema }),
    to: z.strictObject({ mode: PermissionModeSchema }),
    preset: PermissionModeSchema,
    revision: Count,
  }),
  NetworkFetchStateChanged: z.strictObject({
    attemptId: Id,
    state: z.enum(['PREPARED', 'RELEASED', 'SUCCEEDED', 'STALE', 'UNKNOWN']),
    reason: Text.nullable(),
  }),
  ScheduledCreated: z.strictObject({ scheduleId: Id, title: Text }),
  ScheduledUpdated: z.strictObject({ scheduleId: Id }),
  ScheduledResumed: z.strictObject({ scheduleId: Id }),
  ScheduledDeleted: z.strictObject({ scheduleId: Id }),
  ScheduledRestored: z.strictObject({ scheduleId: Id }),
  ScheduledPaused: z.strictObject({ scheduleId: Id, reason: Text.nullable() }),
  ScheduledRunRequested: z.strictObject({ scheduleId: Id, runId: Id }),
  ScheduledRunLost: z.strictObject({ scheduleId: Id, runId: Id }),
  ScheduledDispatched: z.strictObject({
    scheduleId: Id,
    runId: Id,
    trigger: z.enum(['SCHEDULE', 'MANUAL', 'CATCH_UP']),
    missedCount: Count,
  }),
  ScheduledMissed: z.strictObject({
    scheduleId: Id,
    runId: Id,
    code: Text.nullable(),
    missedCount: Count,
  }),
  ScheduledFailureAcknowledged: z.strictObject({ scheduleId: Id, failureId: Id, signature: Hash }),
  ScheduledRunFinished: z.strictObject({ scheduleId: Id, runId: Id, status: Text }),
  'job/registered': z.strictObject({
    id: Id,
    taskId: Id,
    operationId: Id,
    argvHash: Hash,
    timeoutMs: Count,
    at: Text,
  }),
  'job/started': z.strictObject({ id: Id, pid: Count, at: Text }),
  'job/stop_requested': z.strictObject({ id: Id, cause: Text, at: Text }),
  'job/settled': z.strictObject({
    id: Id,
    status: Text,
    exitCode: z.number().nullable(),
    signal: Text.nullable(),
    reason: Text.nullable(),
    durationMs: Count.nullable(),
    chargedMs: Count,
    at: Text,
  }),
  'job/orphaned': z.strictObject({ id: Id, reason: Text, at: Text }),
  'job/adopted': z.strictObject({ id: Id, pid: Count.nullable(), at: Text }),
};
const executionEvents = new Set([
  'ExecutionAdmitted',
  'ExecutionStopRequested',
  'ExecutionActionReleased',
  'ExecutionObservationRecorded',
]);
export function executionEventPolicy(type: string, raw: unknown) {
  if (type === 'ScheduledNotice') {
    const value = ScheduledNoticeSchema.parse(raw);
    return result(
      [],
      [],
      [
        ...link('scheduled-task', value.scheduleId, 'scheduleId'),
        ...link('scheduled-run', value.runId, 'runId'),
      ],
    );
  }
  if (type === 'RuntimeSchedulerDecision') {
    const value = z
      .strictObject({
        scopeId: Id,
        policyHash: Hash.nullable(),
        reserve: Count,
        protectedRoot: Count,
        order: z.array(
          z.strictObject({
            scopeId: Id,
            criticalPath: Count,
            unblocks: Count,
            readySequence: Count,
          }),
        ),
      })
      .parse(raw);
    return result(refs(value.policyHash, 'harness-policy', 'policyHash'));
  }
  if (directMetadata[type]) {
    directMetadata[type].parse(raw);
    return result();
  }
  if (executionEvents.has(type)) {
    z.strictObject({
      jobId: Id,
      state: Text,
      reason: Text.nullable(),
      action: Text.nullable(),
    }).parse(raw);
    return result();
  }
  if (basicCommit[type]) {
    commitDetail(raw, basicCommit[type]);
    return result();
  }
  if (type === 'OperationSettled') {
    const value = commitDetail(
      raw,
      z.strictObject({
        operationId: Id,
        outcome: z.enum(['SUCCEEDED', 'FAILED', 'UNKNOWN']),
        actualCost: Count.nullable(),
        artifactHash: Hash.nullable(),
      }),
    ) as {
      operationId: string;
      artifactHash: string | null;
    };
    return result(
      refs(value.artifactHash, 'opaque', 'detail.artifactHash'),
      [],
      link('operation', value.operationId, 'detail.operationId'),
    );
  }
  if (type === 'RunPresetSaved') {
    const value = z
      .strictObject({ presetId: Id, revision: Count, configArtifactHash: Hash })
      .parse(raw);
    return result(refs(value.configArtifactHash, 'preset-config', 'configArtifactHash'));
  }
  if (type === 'UserWorkspaceReviewed') {
    const value = commitDetail(raw, z.strictObject({ review: z.unknown() }));
    return projectRecordRetentionPolicy('workspace-review', 'event-review', value.review);
  }
  if (type === 'UserWorkspaceEnabled' || type === 'UserWorkspaceRootAdded') {
    const value = commitDetail(
      raw,
      z.strictObject({
        workspaceId: Id,
        revisionHash: Hash,
        ...(type === 'UserWorkspaceRootAdded'
          ? { roots: z.array(WorkspaceRootSchema).optional() }
          : {}),
      }),
    ) as { revisionHash: string };
    return result(refs(value.revisionHash, 'workspace-revision', 'detail.revisionHash'));
  }
  if (type === 'WorkspaceSyncedFromDisk') {
    const value = z.strictObject({ from: Hash, to: Hash, changes: Count }).parse(raw);
    return result([
      ...refs(value.from, 'workspace-revision', 'from'),
      ...refs(value.to, 'workspace-revision', 'to'),
    ]);
  }
  if (type === 'WorkPlanRevised') {
    const value = z.strictObject({ version: Hash, previous: Hash.nullable() }).parse(raw);
    return result([
      ...refs(value.version, 'work-plan', 'version'),
      ...refs(value.previous, 'work-plan', 'previous'),
    ]);
  }
  if (type === 'IntegrationAssembled') {
    const value = z
      .strictObject({
        workspaceRevisionHash: Hash,
        inputManifestHash: Hash,
        scopeId: Id,
        candidateArtifactHash: Hash,
      })
      .parse(raw);
    return result([
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...refs(value.inputManifestHash, 'project-manifest', 'inputManifestHash'),
      ...refs(value.candidateArtifactHash, 'work-proposal', 'candidateArtifactHash'),
    ]);
  }
  if (type === 'CompositionValidated') {
    const value = z
      .strictObject({
        id: Id,
        status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE']),
        reportHash: Hash,
        jobId: Id,
      })
      .parse(raw);
    return result(refs(value.reportHash, 'composition-report', 'reportHash'));
  }
  if (type === 'cluster.toolResultRecorded') {
    const value = z.strictObject({ resultId: Id, scopeId: Id, artifactHash: Hash }).parse(raw);
    return result(
      refs(value.artifactHash, 'opaque', 'artifactHash'),
      [],
      link('cluster-tool-result', value.resultId, 'resultId'),
    );
  }
  return undefined;
}

export const EXECUTION_EVENT_TYPES = [
  ...EXECUTION_EXTRA_EVENT_TYPES,
  ...Object.keys(basicCommit),
  ...Object.keys(directMetadata),
  ...executionEvents,
  'OperationSettled',
  'RunPresetSaved',
  'UserWorkspaceReviewed',
  'UserWorkspaceEnabled',
  'UserWorkspaceRootAdded',
  'WorkspaceSyncedFromDisk',
  'WorkPlanRevised',
  'IntegrationAssembled',
  'CompositionValidated',
  'cluster.toolResultRecorded',
  'RuntimeSchedulerDecision',
  'ScheduledNotice',
];
