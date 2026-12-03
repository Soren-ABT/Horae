import { z } from 'zod';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { ResearchDossierRefSchema, ResearchReadUsageSchema } from '../../contracts/src/research.js';
import { retainedCommitDetail } from './retention-commit.js';
import {
  referencedArtifacts,
  retentionResult,
  type ReferenceRule,
  type UserRetentionResult,
} from './retention-user-common.js';
const Id = z.string().min(1),
  Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().nonnegative();
const commit: Record<string, z.ZodType> = {
  UserToolDenied: z.strictObject({ requestId: Id, reason: z.string().nullable() }),
  UserToolReleased: z.strictObject({
    requestId: Id,
    attemptId: Id,
    name: Id,
    snapshotId: Id,
    monetaryCharge: z.literal(0),
    accounting: z.enum([
      'bounded-local-working-copy',
      'bounded-local-snapshot-read',
      'task-scoped-browser',
      'task-scoped-web-search',
      'task-scoped-mcp',
    ]),
    workspaceId: Id.optional(),
    revisionHash: Hash.optional(),
    writtenBytesReserved: Count.optional(),
    profileRevision: Count.optional(),
    grantRevision: Count.optional(),
  }),
  UserToolStateChanged: z.strictObject({ requestId: Id, reason: z.string().optional() }),
  UserKnowledgeToolReleased: KnowledgeBindingSchema.extend({
    requestId: Id,
    attemptId: Id,
    name: z.enum(['knowledge.search', 'knowledge.read']),
  }),
  UserKnowledgeToolSettled: KnowledgeBindingSchema.extend({
    requestId: Id,
    resultArtifactHash: Hash,
    status: z.string(),
    current: z.boolean(),
  }),
  UserLocalToolSettled: z.strictObject({
    requestId: Id,
    name: Id,
    resultArtifactHash: Hash,
    resultStatus: z.string(),
    scannedBytes: Count,
    externalEffect: z.literal(false),
  }),
  UserResearchToolSettled: ResearchReadUsageSchema.safeExtend({
    requestId: Id,
    name: Id,
    resultArtifactHash: Hash,
    resultStatus: z.string(),
    externalEffect: z.literal(false),
  }),
  NativeToolRefused: z.strictObject({ turnId: Id, operationId: Id, tools: z.array(z.string()) }),
  ResearchEvidenceEnabled: z.strictObject({ policyRevision: Count, policyArtifactHash: Hash }),
  ResearchDossierProposed: z.strictObject({
    dossier: ResearchDossierRefSchema,
    provenance: z.union([
      z.strictObject({
        kind: z.literal('USER'),
        workerPatch: z
          .strictObject({ patchId: Id, artifactHash: Hash, scopeId: Id, operationId: Id })
          .optional(),
      }),
      z.strictObject({
        kind: z.literal('ROOT_MODEL'),
        turnId: Id,
        operationId: Id,
        toolRequestId: Id.optional(),
        workerPatch: z
          .strictObject({ patchId: Id, artifactHash: Hash, scopeId: Id, operationId: Id })
          .optional(),
      }),
    ]),
  }),
  ResearchEvidenceChecked: z.strictObject({
    checkId: Id,
    dossier: ResearchDossierRefSchema,
    deliveryEligible: z.boolean(),
  }),
  SubagentStarted: z.strictObject({ subagentId: Id, requestId: Id }),
  SubagentDenied: z.strictObject({ requestId: Id, reason: z.string() }),
  SubagentReconciled: z.strictObject({
    subagentId: Id,
    state: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'ORPHANED', 'UNKNOWN']),
  }),
};
const direct: Record<string, z.ZodType> = {
  UserToolResultRecorded: z.strictObject({
    requestId: Id,
    attemptId: Id,
    resultArtifactHash: Hash,
    status: z.string(),
    historical: z.boolean(),
    scannedBytes: Count,
    resultBytes: Count,
  }),
  UserScopedKnowledgeAbandoned: z.strictObject({
    requestId: Id,
    scanUpperBound: Count,
    resultUpperBound: Count,
    lateResultIsHistorical: z.literal(true),
    processExitNotAsserted: z.literal(true),
  }),
  SubagentUnknown: z.strictObject({ subagentId: Id, reason: z.string().nullable() }),
  SubagentSettled: z.strictObject({
    subagentId: Id,
    state: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'ORPHANED']),
    resultArtifactHash: Hash,
    cost: Count,
  }),
};
export function userToolEventRetention(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const schema = commit[type] ?? direct[type];
  if (!schema) return undefined;
  const v = (commit[type] ? retainedCommitDetail(raw, schema) : schema.parse(raw)) as Record<
    string,
    unknown
  >;
  const refs: readonly ReferenceRule[] =
    type === 'UserKnowledgeToolReleased' || type === 'UserKnowledgeToolSettled'
      ? [
          ['generationHash', 'knowledge-generation'],
          ['resultArtifactHash', 'knowledge-tool-result'],
        ]
      : type === 'UserResearchToolSettled'
        ? [['resultArtifactHash', 'research-tool-result']]
        : type === 'UserLocalToolSettled' || type === 'UserToolResultRecorded'
          ? [['resultArtifactHash', 'user-tool-result']]
          : type === 'SubagentSettled'
            ? [['resultArtifactHash', 'delegate-tool-result']]
            : type === 'ResearchEvidenceEnabled'
              ? [['policyArtifactHash', 'research-policy']]
              : type === 'ResearchDossierProposed'
                ? [
                    ['dossier.artifactHash', 'research-dossier'],
                    ['provenance.workerPatch.artifactHash', 'evidence-patch'],
                  ]
                : type === 'ResearchEvidenceChecked'
                  ? [['dossier.artifactHash', 'research-dossier']]
                  : type === 'UserToolReleased'
                    ? [['revisionHash', 'workspace-revision']]
                    : [];
  return retentionResult(referencedArtifacts(v, refs));
}
