import { z } from 'zod';
import { AttachmentSelectionSchema } from '../../contracts/src/attachments.js';
import { WorkProposalSchema } from '../../contracts/src/user-task.js';
import { ProjectSnapshotSummarySchema } from '../../contracts/src/project.js';
import { KnowledgeBindingSchema } from '../../contracts/src/knowledge.js';
import { BrowserToolCallSchema } from '../../contracts/src/browser.js';
import { taskViewRetention } from './retention-execution-operations.js';
import { userToolRequestRetention } from './retention-user-tools.js';
import { userResearchArtifactRetention } from './retention-user-research.js';
import { knowledgeBindingRetention } from './retention-user-knowledge.js';
import { researchSourceRetention } from './retention-user-research.js';
import { ResearchDraftSchema } from '../../contracts/src/research.js';
import { userBranchRecordRetention } from './retention-user-branches.js';
import { runtimeLearningReceiptRetention } from './retention-user-learning-receipts.js';
import {
  combineRetention,
  referencedArtifacts,
  retentionResult,
  type UserRetentionResult,
} from './retention-user-common.js';
const Id = z.string().min(1),
  Hash = z.string().regex(/^[a-f0-9]{64}$/),
  Count = z.number().int().nonnegative();
const Applied = z.strictObject({
  authorizationVersion: Count.optional(),
  materialsHash: Hash.optional(),
  inputVersion: Count,
  ownerEpoch: Count,
  messageId: Id,
  runId: Id.nullable(),
  appliedAfterTurnId: Id.nullable(),
});
export const SubmissionReceiptSchema = z.strictObject({
  attachments: z.array(AttachmentSelectionSchema).optional(),
  submissionId: Id,
  taskId: Id,
  sequence: Count,
  predecessorId: Id.nullable(),
  enqueuedAt: z.string(),
  intent: z.enum(['SAVE', 'ADVANCE', 'QUEUE', 'INTERRUPT']),
  status: z.enum(['RECEIVED', 'QUEUED', 'APPLIED', 'REJECTED']),
  reason: z.string().nullable(),
  messageArtifactHash: Hash,
  runPolicy: z.strictObject({ maxSteps: Count }).nullable(),
  messageExcerpt: z.string(),
  messageTruncated: z.boolean(),
  admitted: z.strictObject({
    inputVersion: Count,
    contractVersion: Count,
    authorizationVersion: Count,
    ownerEpoch: Count,
    runId: Id.nullable(),
  }),
  applied: Applied.nullable(),
});
export function submissionReceiptRetention(raw: unknown): UserRetentionResult {
  const value = SubmissionReceiptSchema.parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['messageArtifactHash', 'opaque'],
      ['attachments.*.manifestHash', 'attachment-manifest'],
    ]),
  );
}
function descriptorRetention(raw: unknown): UserRetentionResult {
  const base = {
    requestId: Id,
    attemptId: Id,
    argsHash: Hash,
    call: WorkProposalSchema.shape.tool.unwrap(),
  };
  if (raw && typeof raw === 'object' && 'knowledge' in raw) {
    const value = z.strictObject({ ...base, knowledge: KnowledgeBindingSchema }).parse(raw);
    return knowledgeBindingRetention(value.knowledge);
  }
  if (raw && typeof raw === 'object' && 'browser' in raw) {
    z.strictObject({
      ...base,
      call: BrowserToolCallSchema,
      browser: z.strictObject({
        origins: z.array(z.string()),
        authorizationVersion: z.number().int().positive().optional(),
      }),
      taskId: Id,
    }).parse(raw);
    return retentionResult();
  }
  const value = z
    .strictObject({
      ...base,
      summary: ProjectSnapshotSummarySchema,
      executionJobId: Id.optional(),
      workspace: z.strictObject({ id: Id, revisionHash: Hash }).optional(),
    })
    .parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['summary.manifestHash', 'project-manifest'],
      ['workspace.revisionHash', 'workspace-revision'],
    ]),
  );
}
export function userDomainReceiptRetention(raw: unknown): UserRetentionResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if ('view' in row && 'runId' in row && !('execution' in row)) {
    const value = z.strictObject({ view: z.unknown(), runId: Id }).parse(raw);
    return taskViewRetention(value.view);
  }
  if ('view' in row && 'fork' in row) {
    const value = z.strictObject({ view: z.unknown(), fork: z.unknown() }).parse(raw);
    return combineRetention(
      taskViewRetention(value.view),
      userBranchRecordRetention('task-fork', 'receipt', value.fork),
    );
  }
  if ('toolRequestId' in row && 'childTaskId' in row)
    return userBranchRecordRetention('subagent', Id.parse(row.id), raw);
  if ('policy' in row && 'dossier' in row && 'freshness' in row) {
    const value = z
      .strictObject({
        policy: z.unknown().nullable(),
        dossier: z.unknown().nullable(),
        draft: ResearchDraftSchema.nullable(),
        check: z.unknown().nullable(),
        deliveryCandidate: z.strictObject({ turnId: Id, artifactHash: Hash }).nullable(),
        freshness: z.enum(['NONE', 'CURRENT', 'STALE', 'UNAVAILABLE']),
        unknownCoverage: z.array(z.string()),
        allowedActions: z.strictObject({
          enable: z.boolean(),
          propose: z.boolean(),
          check: z.boolean(),
          acknowledge: z.boolean(),
        }),
      })
      .parse(raw);
    const snapshots: NonNullable<UserRetentionResult['snapshots']> = [];
    for (const [key, kind, idKey] of [
      ['policy', 'research-policy', 'taskId'],
      ['dossier', 'research-dossier', 'id'],
      ['check', 'research-check', 'id'],
    ] as const) {
      const item = value[key] as Record<string, unknown> | null;
      if (item) snapshots.push({ kind, id: Id.parse(item[idKey]), value: item, path: key });
    }
    return combineRetention(
      retentionResult(
        referencedArtifacts(value, [['deliveryCandidate.artifactHash', 'model-output']]),
        [],
        [],
        snapshots,
      ),
      ...(value.draft?.sources ?? []).map((source, index) =>
        researchSourceRetention(source, `draft.sources[${index}]`),
      ),
    );
  }
  if ('receipt' in row && 'view' in row) {
    const value = z
      .strictObject({ receipt: SubmissionReceiptSchema, view: z.unknown() })
      .parse(raw);
    return combineRetention(
      taskViewRetention(value.view),
      submissionReceiptRetention(value.receipt),
    );
  }
  if ('yielded' in row && 'view' in row) {
    const value = z.strictObject({ yielded: z.boolean(), view: z.unknown() }).parse(raw);
    return taskViewRetention(value.view);
  }
  if ('released' in row && 'request' in row && 'descriptor' in row) {
    const value = z
      .strictObject({
        view: z.unknown(),
        released: z.boolean(),
        request: z.unknown().nullable(),
        descriptor: z.unknown().nullable(),
        result: z.unknown().optional(),
        subagent: z.unknown().optional(),
      })
      .parse(raw);
    const request = value.request as { id?: unknown } | null;
    return combineRetention(
      taskViewRetention(value.view),
      request ? userToolRequestRetention(request) : undefined,
      value.descriptor ? descriptorRetention(value.descriptor) : undefined,
      value.result
        ? userResearchArtifactRetention('research-tool-result', value.result)
        : undefined,
      retentionResult(
        [],
        [],
        [],
        [
          ...(request
            ? [
                {
                  kind: 'user-tool-request',
                  id: Id.parse(request.id),
                  value: request,
                  path: 'request',
                },
              ]
            : []),
          ...(value.subagent
            ? [
                {
                  kind: 'subagent',
                  id: Id.parse((value.subagent as { id?: unknown }).id),
                  value: value.subagent,
                  path: 'subagent',
                },
              ]
            : []),
        ],
      ),
    );
  }
  if ('submissionId' in row && 'messageArtifactHash' in row) return submissionReceiptRetention(raw);
  return runtimeLearningReceiptRetention(raw);
}
