import { z } from 'zod';
import { RuntimeRefSchema, RuntimeConsumerSchema } from '../../contracts/src/runtime.js';
import { ApprovalPolicySchema, ApprovalRequestSchema } from '../../contracts/src/approval.js';
import {
  ApprovalReviewerPolicySchema,
  ApprovalReviewSchema,
} from '../../contracts/src/approval-review.js';
import { BrowserGrantSchema } from '../../contracts/src/browser.js';
import { HostExecRecordSchema } from '../../contracts/src/host-exec.js';
import { HostExecGrantSchema } from '../../contracts/src/host-exec-grant.js';
import { BackgroundJobRecordSchema } from '../../contracts/src/background-job.js';
import { NetGrantSchema, NetFetchRecordSchema } from '../../contracts/src/net.js';
import { WebSearchProfileSchema } from '../../contracts/src/web-search.js';
import {
  ManagedMcpServerSchema,
  McpModeDefaultsSchema,
  McpTaskGrantSchema,
} from '../../contracts/src/mcp-registry.js';
import {
  PluginCatalogRecordSchema,
  PluginInstallRecordSchema,
  PluginVersionRecordSchema,
} from '../../contracts/src/extensions.js';
import {
  ActiveSkillRecordSchema,
  SkillCandidateSchema,
  UserSkillRecordSchema,
} from '../../contracts/src/skills.js';
import {
  PluginHookRunSchema,
  PluginToolHookVetoSchema,
} from '../../contracts/src/lifecycle-hooks.js';
import { VideoManifestSchema } from '../../contracts/src/video.js';
import { NetFetchAttemptSchema } from '../../contracts/src/net-operation.js';
import {
  PreparedExecutionSchema,
  ExecutionHandleSchema,
  ExecutionObservationSchema,
  ExecutionOutputSchema,
  ExecutionProbeSchema,
  ExecutionEnvironmentSchema,
  ExecutionArtifactManifestSchema,
} from '../../contracts/src/execution.js';
import {
  ExecutionToolResultSchema,
  ExecutionRequestErrorResultSchema,
} from '../../contracts/src/user-execution.js';
import { ObjectRefSchema } from '../../contracts/src/objects.js';
import { ToolRuleLayerSchema } from '../../contracts/src/tool-rules.js';
import { Count, Hash, Id, Text, refs, result } from './retention-execution-types.js';

const Job = z.strictObject({
  launchAuthorization: z
    .strictObject({
      source: z.enum(['SANDBOX', 'APPROVAL']),
      permissionRevision: Count,
      ruleFingerprint: Hash,
    })
    .optional(),
  originRuntime: RuntimeRefSchema.optional(),
  consumer: RuntimeConsumerSchema.optional(),
  id: Id,
  taskId: Id,
  toolRequestId: Id,
  inputVersion: Count,
  contractVersion: Count,
  authorizationVersion: Count,
  workspaceId: Id,
  workspaceRevisionHash: Hash,
  environmentId: Id,
  environmentRevision: Count,
  descriptor: PreparedExecutionSchema,
  handle: ExecutionHandleSchema.nullable(),
  state: z.enum([
    'PREPARED',
    'PREPARING',
    'READY',
    'STARTING',
    'RUNNING',
    'EXITED',
    'COLLECTED',
    'UNKNOWN',
    'CLEANED',
  ]),
  action: z
    .strictObject({
      id: Id,
      kind: z.enum(['PREPARE', 'START', 'INSPECT', 'STOP', 'COLLECT', 'CLEANUP']),
    })
    .nullable(),
  startReleased: z.boolean(),
  stopRequested: z.boolean(),
  reason: Text.nullable(),
  outcome: z.enum(['EXITED', 'CANCELLED', 'ENVIRONMENT_UNAVAILABLE', 'HARNESS_ERROR']).nullable(),
  observation: ExecutionObservationSchema.nullable(),
  output: ExecutionOutputSchema.nullable(),
  resultArtifactHash: Hash.nullable(),
  createdAt: Text,
  updatedAt: Text,
  deadlineAt: Text.nullable(),
  timeoutMs: Count,
});
const Permission = z.union([
  z.strictObject({
    taskId: Id,
    mode: z.enum(['ask', 'auto', 'full']),
    revision: Count,
    updatedAt: Text,
    dangerAcknowledgedAt: Text.nullable(),
  }),
  z.strictObject({
    taskId: Id,
    sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
    approval: z.enum(['ask', 'auto', 'never']),
    revision: Count,
    updatedAt: Text,
    dangerAcknowledgedAt: Text.nullable(),
  }),
]);
function executionResultEdges(raw: unknown) {
  const value = ExecutionToolResultSchema.or(ExecutionRequestErrorResultSchema).parse(raw);
  const base = [
    ...refs(value.revisionHash, 'workspace-revision', 'revisionHash'),
    ...refs(value.manifestHash, 'project-manifest', 'manifestHash'),
    ...value.sourceRefs.flatMap((source, index) =>
      refs(source.artifactHash, 'opaque', `sourceRefs[${index}].artifactHash`),
    ),
  ];
  if (value.payload.kind !== 'execution') return base;
  return [
    ...base,
    ...refs(value.payload.stdoutHash, 'opaque', 'payload.stdoutHash'),
    ...refs(value.payload.stderrHash, 'opaque', 'payload.stderrHash'),
    ...refs(
      value.payload.procedureValidation?.procedureVersion,
      'procedure-definition',
      'payload.procedureValidation.procedureVersion',
    ),
    ...refs(
      value.payload.procedureValidation?.outputManifestHash,
      'execution-manifest',
      'payload.procedureValidation.outputManifestHash',
    ),
    ...refs(
      value.payload.artifactManifestHash,
      'execution-manifest',
      'payload.artifactManifestHash',
    ),
    ...refs(
      value.payload.batchValidation?.artifactManifestHash,
      'execution-manifest',
      'payload.batchValidation.artifactManifestHash',
    ),
    ...(value.payload.objects ?? []).flatMap((object, index) =>
      refs(
        object.version,
        object.kind === 'candidate' ? 'work-proposal' : 'opaque',
        `payload.objects[${index}].version`,
      ),
    ),
  ];
}
function transformRetention(kind: string, raw: unknown) {
  if (kind === 'object-transform') {
    const value = z
      .strictObject({
        taskId: Id,
        scopeId: Id.nullable(),
        requestId: Id,
        inputRefs: z.array(ObjectRefSchema),
        expectedItemIds: z.array(Id),
        workspaceRevisionHash: Hash,
        language: z.enum(['node', 'python']),
      })
      .parse(raw);
    return result([
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...value.inputRefs.flatMap((input, index) =>
        refs(
          input.version,
          input.kind === 'candidate' ? 'work-proposal' : 'opaque',
          `inputRefs[${index}].version`,
        ),
      ),
    ]);
  }
  if (kind === 'object-transform-validation') {
    const value = z
      .strictObject({
        requestId: Id,
        jobId: Id,
        artifactManifestHash: Hash,
        status: Text,
        reason: Text,
      })
      .parse(raw);
    return result(refs(value.artifactManifestHash, 'execution-manifest', 'artifactManifestHash'));
  }
  return undefined;
}
export { Job as ExecutionJobRetentionSchema };
export function executionJobRetention(raw: unknown, current: boolean) {
  const value = Job.parse(raw),
    descriptor = value.descriptor;
  return result(
    [
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...refs(descriptor.inputManifestHash, 'project-manifest', 'descriptor.inputManifestHash'),
      ...refs(descriptor.inputArchiveHash, 'opaque', 'descriptor.inputArchiveHash'),
      ...descriptor.inputEntries.flatMap((entry, index) =>
        refs(entry.artifactHash, 'opaque', `descriptor.inputEntries[${index}].artifactHash`),
      ),
      ...refs(value.output?.stdoutHash, 'opaque', 'output.stdoutHash'),
      ...refs(value.output?.stderrHash, 'opaque', 'output.stderrHash'),
      ...refs(
        value.output?.artifactManifestHash,
        'execution-manifest',
        'output.artifactManifestHash',
      ),
      ...refs(value.resultArtifactHash, 'execution-result', 'resultArtifactHash'),
    ],
    current && value.state !== 'CLEANED' ? ['UNSETTLED_EXECUTION_JOB:' + value.state] : [],
  );
}
function integrationRecordRetention(kind: string, raw: unknown) {
  switch (kind) {
    case 'mcp-app-action':
      z.strictObject({
        taskId: Id,
        appId: Id,
        sourceRequestId: Id,
        serverId: Id,
        catalogHash: Hash,
        grantRevision: z.number().int().positive(),
        tool: Text,
        argsDigest: Hash,
        status: z.enum(['RELEASED', 'SUCCEEDED', 'FAILED']),
      }).parse(raw);
      return result();
    case 'plugin-catalog':
      PluginCatalogRecordSchema.parse(raw);
      return result();
    case 'plugin-install':
      PluginInstallRecordSchema.parse(raw);
      return result();
    case 'plugin-hook-run':
      PluginHookRunSchema.parse(raw);
      return result();
    case 'plugin-tool-hook-veto':
      PluginToolHookVetoSchema.parse(raw);
      return result();
    case 'plugin-version': {
      const { packageHash } = PluginVersionRecordSchema.parse(raw);
      return result(refs(packageHash, 'opaque', 'packageHash'));
    }
    case 'user-skill': {
      const { card, previousHash } = UserSkillRecordSchema.parse(raw);
      return result([
        ...refs(card.sourceHash, 'opaque', 'card.sourceHash'),
        ...refs(previousHash, 'opaque', 'previousHash'),
      ]);
    }
    case 'skill-candidate': {
      const value = SkillCandidateSchema.parse(raw);
      return result([
        ...refs(value.artifactHash, 'opaque', 'artifactHash'),
        ...refs(value.baseHash, 'opaque', 'baseHash'),
        ...refs(value.sourceHash, 'opaque', 'sourceHash'),
      ]);
    }
    case 'skill-activation': {
      const { card } = ActiveSkillRecordSchema.parse(raw);
      return result(refs(card?.sourceHash, 'opaque', 'card.sourceHash'));
    }
    case 'video-input': {
      const video = VideoManifestSchema.parse(raw);
      return result([
        ...refs(video.artifactHash, 'opaque', 'artifactHash'),
        ...video.frames.flatMap((frame, index) =>
          refs(frame.artifactHash, 'opaque', 'frames.' + index + '.artifactHash'),
        ),
      ]);
    }
    default:
      return undefined;
  }
}

export function effectsRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  if (kind === 'object-transform' || kind === 'object-transform-validation')
    return transformRetention(kind, raw);
  switch (kind) {
    case 'execution-job': {
      return executionJobRetention(raw, true);
    }
    case 'execution-environment':
      ExecutionProbeSchema.parse(raw);
      return result();
    case 'user-execution-grant':
      z.strictObject({
        taskId: Id,
        environmentId: Id,
        environmentRevision: Count,
        environmentHash: Hash,
        environment: ExecutionEnvironmentSchema.optional(),
        authorizationVersion: Count,
        state: z.enum(['ACTIVE', 'REVOKED']),
      }).parse(raw);
      return result(); // environmentHash is the frozen descriptor digest, not an artifact.
    case 'execution-budget':
      z.strictObject({ jobsAllocated: Count, timeMsUsed: Count, timeMsReserved: Count }).parse(raw);
      return result();
    case 'host-exec': {
      const value = HostExecRecordSchema.parse(raw);
      return result(
        [
          ...refs(value.stdoutArtifact, 'opaque', 'stdoutArtifact'),
          ...refs(value.stderrArtifact, 'opaque', 'stderrArtifact'),
        ],
        ['ADMITTED', 'RUNNING', 'UNKNOWN'].includes(value.status)
          ? ['UNSETTLED_HOST_EXEC:' + value.status]
          : [],
      );
    }
    case 'host-exec-grant':
      HostExecGrantSchema.parse(raw);
      return result();
    case 'background-job': {
      const value = BackgroundJobRecordSchema.parse(raw);
      return result(
        [],
        ['EXITED', 'FAILED', 'CANCELLED'].includes(value.status)
          ? []
          : ['UNSETTLED_BACKGROUND_JOB:' + value.status],
      );
    }
    case 'background-job-budget':
      z.strictObject({
        taskId: Id,
        jobsReserved: Count,
        jobsUsed: Count,
        timeMsReserved: Count,
        timeMsUsed: Count,
      }).parse(raw);
      return result();
    case 'permission-state':
      Permission.parse(raw);
      return result();
    case 'tool-rule-layer':
      ToolRuleLayerSchema.parse(raw);
      return result();
    case 'browser-grant':
      BrowserGrantSchema.parse(raw);
      return result();
    case 'approval-policy':
      ApprovalPolicySchema.parse(raw);
      return result();
    case 'approval-review':
      ApprovalReviewSchema.parse(raw);
      return result();
    case 'approval-review-policy':
      ApprovalReviewerPolicySchema.parse(raw);
      return result();
    case 'approval-request': {
      const value = ApprovalRequestSchema.parse(raw);
      return result(
        value.descriptor.call.name === 'browser.control'
          ? []
          : refs(
              value.descriptor.resourceRevisionHash,
              'workspace-revision',
              'descriptor.resourceRevisionHash',
            ),
        ['PENDING', 'APPROVED'].includes(value.status)
          ? ['UNSETTLED_APPROVAL:' + value.status]
          : [],
      );
    }
    case 'approval-root-current':
      z.strictObject({ approvalId: Id.nullable() }).parse(raw);
      return result();
    case 'approval-root-wait':
      z.strictObject({
        taskId: Id,
        runId: Id,
        previousState: z.enum(['ACTIVE', 'PAUSING', 'PAUSED', 'STOPPED']),
        previousReason: Text.nullable(),
      }).parse(raw);
      return result();
    case 'net-grant':
    case 'network-grant':
      NetGrantSchema.parse(raw);
      return result();
    case 'web-search-profile':
      WebSearchProfileSchema.parse(raw);
      return result();
    case 'managed-mcp-server':
      ManagedMcpServerSchema.parse(raw);
      return result();
    case 'managed-mcp-grant':
      McpTaskGrantSchema.parse(raw);
      return result();
    case 'managed-mcp-defaults':
      McpModeDefaultsSchema.parse(raw);
      return result();
    case 'net-fetch': {
      const value = NetFetchRecordSchema.parse(raw);
      return result(refs(value.artifactHash, 'opaque', 'artifactHash'));
    }
    case 'net-fetch-attempt': {
      const value = NetFetchAttemptSchema.parse(raw);
      return result(
        refs(value.result?.artifactHash, 'opaque', 'result.artifactHash'),
        ['PREPARED', 'RELEASED', 'UNKNOWN'].includes(value.state)
          ? ['UNSETTLED_NETWORK:' + value.state]
          : [],
      );
    }
    default:
      return integrationRecordRetention(kind, raw);
  }
}
export function effectsArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'execution-result') return result(executionResultEdges(raw));
  if (format === 'execution-manifest') {
    const value = ExecutionArtifactManifestSchema.parse(raw);
    return result([
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...value.entries.flatMap((entry, index) =>
        refs(entry.artifactHash, 'opaque', `entries[${index}].artifactHash`),
      ),
    ]);
  }
  return undefined;
}
