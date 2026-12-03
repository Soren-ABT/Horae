import { z } from 'zod';
import {
  ClusterHandoffCheckpointSchema,
  ClusterScopeStateSchema,
} from '../../contracts/src/cluster.js';
import { EvidencePatchInputSchema, EvidenceKindSchema } from '../../contracts/src/evidence-view.js';
import { WorkContractResponseSchema } from '../../contracts/src/delegation.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { workProposalRetention } from './retention-user-core.js';
import { researchPatchRetention } from './retention-user-research.js';
import { evidenceAcceptanceRetention } from './retention-execution-evidence.js';
import { Count, Hash, Id, Text, link, refs, result } from './retention-execution-types.js';

const Candidate = z.strictObject({
  artifactHash: Hash,
  operationId: Id,
  turnId: Id,
  scopeEpoch: Count,
  workspaceRevisionHash: Hash.nullable(),
});
const Resolution = z.strictObject({
  candidateArtifactHash: Hash,
  disposition: z.enum(['INCLUDE', 'REJECT', 'DEFER']),
  reason: Text,
});
const Scheduling = z.strictObject({
  scopeId: Id,
  criticalPath: Count,
  unblocks: Count,
  readySequence: Count,
});
const Selection = z.strictObject({
  edgeId: Id,
  candidateId: Id,
  artifactHash: Hash,
  workspaceRevisionHash: Hash.nullable(),
});
const metadata: Record<string, z.ZodType> = {
  CONFIGURED: z.strictObject({ strategy: z.enum(['DELEGATED', 'ULTRA']), roles: z.array(Id) }),
  CONTROL: z.strictObject({ state: ClusterScopeStateSchema, reason: Text, epoch: Count }),
  WAIT: z.strictObject({
    scopeIds: z.array(Id),
    mode: z.enum(['any', 'all']),
    afterSequence: Count,
  }),
  FAILED: z.strictObject({ reason: Text.nullable() }),
  BLOCKED: z.strictObject({
    scopeId: Id.optional(),
    reason: Text.nullable(),
    detail: Text.optional(),
    effectReleased: z.boolean().optional(),
    approvalId: Id.optional(),
    actionId: Id.optional(),
    response: WorkContractResponseSchema.optional(),
  }),
  GENERATION: z.union([
    z.strictObject({ previousPlanId: Id, inputVersion: Count }),
    z.strictObject({ previousPlanId: Id, reason: Text, existingScopesRetained: z.literal(true) }),
  ]),
  TURN_YIELDED: z.strictObject({
    turnId: Id,
    operationId: Id,
    reason: Text,
    unusedTurnAllocationReturned: z.boolean(),
  }),
  REASONING_WAIT: z.strictObject({
    workUnitId: Id.nullable(),
    unresolvedReason: z.string().optional(),
  }),
  REASONING_RETURNED: z.strictObject({ workUnitId: Id.nullable() }),
  REASONING_REQUESTED: z.strictObject({
    started: z.boolean(),
    reason: Text,
    workUnitId: Id.optional(),
  }),
  REASONING_SKIPPED: z.strictObject({
    started: z.boolean(),
    reason: Text,
    workUnitId: Id.optional(),
  }),
  APPROVAL_READY: z.strictObject({
    scopeId: Id,
    approvalId: Id,
    reason: Text.nullable(),
    effectReleased: z.literal(false),
  }),
};
export const CLUSTER_TEXT_MESSAGE_TYPES = new Set([
  'FOLLOW_UP',
  'EVIDENCE',
  'DEPENDENCY_READY',
  'CONFLICT',
  'REVIEW',
  'CORRECTION',
  'NEEDS_INPUT',
]);

function statusRetention(raw: unknown) {
  const Page = z.strictObject({
    artifactHash: Hash,
    offsetBytes: Count,
    totalBytes: Count,
    text: Text,
    nextOffsetBytes: Count.nullable(),
    truncated: z.boolean(),
  });
  const value = z
    .array(
      z.strictObject({
        id: Id,
        state: ClusterScopeStateSchema,
        epoch: Count,
        dependencies: z.array(Id),
        candidate: Candidate.nullable(),
        resolution: Resolution.nullable(),
        page: Page.optional(),
      }),
    )
    .parse(raw);
  return result(
    value.flatMap((scope, index) => [
      ...refs(scope.candidate?.artifactHash, 'work-proposal', `[${index}].candidate.artifactHash`),
      ...refs(
        scope.candidate?.workspaceRevisionHash,
        'workspace-revision',
        `[${index}].candidate.workspaceRevisionHash`,
      ),
      ...refs(
        scope.resolution?.candidateArtifactHash,
        'work-proposal',
        `[${index}].resolution.candidateArtifactHash`,
      ),
      ...refs(scope.page?.artifactHash, 'work-proposal', `[${index}].page.artifactHash`),
    ]),
  );
}
function evidenceMessageRetention(type: string, raw: unknown) {
  if (type === 'EVIDENCE_VIEW') {
    const value = z.strictObject({ viewId: Id, viewHash: Hash }).parse(raw);
    return result(refs(value.viewHash, 'evidence-view', 'viewHash'));
  }
  if (type === 'EVIDENCE_PATCH_ACCEPTED') {
    const value = z.strictObject({ receipt: z.unknown(), reason: Text }).parse(raw);
    return evidenceAcceptanceRetention(value.receipt);
  }
  if (type === 'EVIDENCE_PATCH') {
    const value = z
      .strictObject({
        patchId: Id,
        artifactHash: Hash,
        viewId: Id,
        reason: Text,
        readSet: EvidencePatchInputSchema.shape.readSet,
        patch: EvidencePatchInputSchema.shape.patch,
        writeSet: z.array(
          z.strictObject({ kind: EvidenceKindSchema, id: Id, previousVersion: Hash.nullable() }),
        ),
        counterexamples: z.array(Text),
        unresolved: z.array(Text),
      })
      .parse(raw);
    const child = researchPatchRetention(value.patch, 'patch');
    return result(
      [...refs(value.artifactHash, 'evidence-patch', 'artifactHash'), ...child.edges],
      child.blockers,
      child.records,
    );
  }
  return undefined;
}
function executionMessageRetention(type: string, raw: unknown) {
  if (type === 'TOOL_RESULT') {
    const denial = z
      .strictObject({
        scopeId: Id,
        approvalId: Id,
        reason: Text.nullable(),
        effectReleased: z.literal(false),
      })
      .safeParse(raw);
    if (denial.success) return result();
    const value = z
      .strictObject({
        requestId: Id,
        artifactHash: Hash,
        receiptArtifactHash: Hash.nullable().optional(),
        effectReleased: z.boolean().optional(),
        externalExecutor: z.literal('builtin-knowledge-mcp-v1').optional(),
      })
      .parse(raw);
    return result(
      [
        ...refs(value.artifactHash, 'opaque', 'artifactHash'),
        ...refs(value.receiptArtifactHash, 'user-tool-receipt', 'receiptArtifactHash'),
      ],
      [],
      link('cluster-tool-result', value.requestId, 'requestId'),
    );
  }
  if (type === 'TURN_ADMITTED') {
    const value = z
      .strictObject({
        turnId: Id,
        operationId: Id,
        scheduling: Scheduling.nullable(),
        dependencySelections: z.array(Selection),
      })
      .parse(raw);
    return result(
      value.dependencySelections.flatMap((item, index) => [
        ...refs(item.artifactHash, 'work-proposal', `dependencySelections[${index}].artifactHash`),
        ...refs(
          item.workspaceRevisionHash,
          'workspace-revision',
          `dependencySelections[${index}].workspaceRevisionHash`,
        ),
      ]),
      [],
      link('cluster-turn', value.turnId, 'turnId'),
    );
  }
  if (type === 'TOOL_QUEUED') {
    const value = z
      .strictObject({
        requestId: Id,
        knowledgeTarget: z.strictObject({ collectionId: Id, generationHash: Hash }),
      })
      .parse(raw);
    return result(
      refs(
        value.knowledgeTarget.generationHash,
        'knowledge-generation',
        'knowledgeTarget.generationHash',
      ),
    );
  }
  return undefined;
}
export function clusterMessageArtifactRetentionPolicy(format: string, raw: unknown) {
  if (!format.startsWith('cluster-message:')) return undefined;
  const type = format.slice('cluster-message:'.length);
  const schema = metadata[type];
  if (schema) {
    const value = schema.parse(raw) as { response?: { packetHash: string } };
    return result(refs(value.response?.packetHash, 'cluster-packet', 'response.packetHash'));
  }
  const evidence = evidenceMessageRetention(type, raw) ?? executionMessageRetention(type, raw);
  if (evidence) return evidence;
  if (type === 'STATUS') return statusRetention(raw);
  if (type === 'SPAWNED' || type === 'WORK_REVISED') {
    const value = (
      type === 'SPAWNED'
        ? z.strictObject({ roleId: Id, packetArtifactHash: Hash })
        : z.strictObject({ reason: Text, packetArtifactHash: Hash })
    ).parse(raw);
    return result(refs(value.packetArtifactHash, 'cluster-packet', 'packetArtifactHash'));
  }
  if (type === 'MERGED') {
    const value = Resolution.extend({ scopeId: Id }).parse(raw);
    return result(refs(value.candidateArtifactHash, 'work-proposal', 'candidateArtifactHash'));
  }
  if (type === 'CANDIDATE') {
    const value = z.strictObject({ candidate: Candidate, message: Text }).parse(raw);
    return result([
      ...refs(value.candidate.artifactHash, 'work-proposal', 'candidate.artifactHash'),
      ...refs(
        value.candidate.workspaceRevisionHash,
        'workspace-revision',
        'candidate.workspaceRevisionHash',
      ),
    ]);
  }
  if (type === 'REASONING_RESPONSE') {
    const value = z
      .strictObject({
        workUnitId: Id,
        responseArtifactHash: Hash,
        proposal: WorkProposalSchema,
        assurance: z.literal('UNVERIFIED_ADVISORY'),
      })
      .parse(raw);
    const child = workProposalRetention(value.proposal);
    return result(
      [
        ...refs(value.responseArtifactHash, 'work-proposal', 'responseArtifactHash'),
        ...child.edges,
      ],
      child.blockers,
      child.records,
    );
  }
  if (type === 'HANDOFF') {
    if (typeof raw === 'string') return result();
    const value = ClusterHandoffCheckpointSchema.parse(raw);
    return result([
      ...refs(value.workspaceRevisionHash, 'workspace-revision', 'workspaceRevisionHash'),
      ...value.artifactHashes.flatMap((hash, index) =>
        refs(hash, 'opaque', `artifactHashes[${index}]`),
      ),
    ]);
  }
  return result([], ['UNSUPPORTED_CLUSTER_MESSAGE_TYPE:' + type]);
}
