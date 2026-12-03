import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HoraeError, canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import {
  CollaborationPlanSchema,
  CollaborationStageSchema,
  type CollaborationPlan,
  type CollaborationStage,
  type CollaborationTurn,
} from '../../contracts/src/collaboration.js';
import { ModelExecutionRecordSchema } from '../../contracts/src/model-execution.js';
import {
  UserStageRecallRequestSchema,
  WorkProposalSchema,
  type UserTaskState,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const StageHistoryEntrySchema = CollaborationStageSchema.extend({
  ordinal: z.number().int().positive(),
  modelSource: z.strictObject({
    provider: z.enum(['openai', 'anthropic', 'google']),
    model: z.string().min(1),
    revision: z.number().int().positive(),
  }),
  currentVersion: z.boolean(),
  recallEligibility: z.enum(['AUTHORIZED', 'AUTHORIZATION_CHANGED']),
});
export type StageHistoryEntry = z.infer<typeof StageHistoryEntrySchema>;
export const StageRecallPageSchema = z.strictObject({
  source: StageHistoryEntrySchema,
  authority: z.literal('untrusted-historical-model-proposal'),
  assurance: z.literal('not-independent-verification-or-current-PASS'),
  offsetBytes: z.number().int().nonnegative(),
  endOffsetBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().min(1).max(65536),
  nextOffsetBytes: z.number().int().nonnegative().nullable(),
  complete: z.boolean(),
  contentHash: digest,
  content: z.string().max(16384),
});
export type StageRecallPage = z.infer<typeof StageRecallPageSchema>;
type RecallRequest = z.infer<typeof UserStageRecallRequestSchema>;
const marker = (stage: CollaborationStage): CollaborationTurn => ({
  planId: stage.planId,
  revision: stage.revision,
  generation: stage.generation,
  phase: stage.phase,
  round: stage.round,
  inputVersion: stage.inputVersion,
  contractVersion: stage.contractVersion,
  authorizationVersion: stage.authorizationVersion,
});
function invalid(message: string): never {
  throw new HoraeError('STAGE_RECALL_REFERENCE_INVALID', message);
}

/** Metadata only: missing originals do not erase the existence of historical work. */
export function stageHistory(store: Store, task: Task): StageHistoryEntry[] {
  try {
    return stageHistoryMetadata(store, task);
  } catch (error) {
    if (error instanceof HoraeError) throw error;
    invalid('Historical stage metadata or model provenance is malformed');
  }
}
function stageHistoryMetadata(store: Store, task: Task): StageHistoryEntry[] {
  const state = store.getRecord<UserTaskState>('user-state', task.id);
  const plans = new Map(
    store.recordsForTask<CollaborationPlan>('user-collaboration', task.id).map((raw) => {
      const plan = CollaborationPlanSchema.parse(raw);
      return [plan.id, plan] as const;
    }),
  );
  const turns = new Map(
    store.recordsForTask<UserTurnRecord>('user-turn', task.id).map((turn) => [turn.id, turn]),
  );
  const entries = store
    .recordsForTask<CollaborationStage>('user-collaboration-stage', task.id)
    .filter((stage) => plans.has(stage.planId))
    .map((raw) => {
      const stage = CollaborationStageSchema.parse(raw),
        plan = plans.get(stage.planId)!,
        turn = turns.get(stage.turnId);
      if (
        !turn ||
        turn.status !== 'SETTLED' ||
        turn.responseArtifactHash !== stage.artifactHash ||
        canonicalJson(turn.collaboration) !== canonicalJson(marker(stage)) ||
        stage.revision !== plan.revision ||
        stage.round > plan.rounds ||
        (stage.phase === 'SOLVE' && stage.round !== 1) ||
        stage.inputVersion > task.inputVersion ||
        stage.contractVersion > task.contractVersion ||
        stage.authorizationVersion > task.authorizationVersion
      )
        invalid('Historical stage does not match an issued, settled task turn');
      const executionRaw = store.getRecord('model-execution', turn.operationId);
      const execution = ModelExecutionRecordSchema.parse(executionRaw);
      const binding = (stage.phase === 'REVIEW' ? plan.reviewer : plan.primary).modelBinding;
      const operation = store.getRecord<Operation>('operation', turn.operationId);
      if (
        execution.taskId !== task.id ||
        execution.turnId !== turn.id ||
        execution.operationId !== turn.operationId ||
        execution.inputVersion !== stage.inputVersion ||
        execution.contractVersion !== stage.contractVersion ||
        canonicalJson(execution.binding) !== canonicalJson(binding) ||
        !operation ||
        operation.taskId !== task.id ||
        operation.inputVersion !== stage.inputVersion ||
        operation.contractVersion !== stage.contractVersion ||
        operation.authorizationVersion !== stage.authorizationVersion ||
        operation.status !== 'SUCCEEDED'
      )
        invalid('Historical stage model provenance is inconsistent');
      return StageHistoryEntrySchema.parse({
        ...stage,
        ordinal: turn.ordinal,
        modelSource: {
          provider: binding.provider,
          model: binding.model,
          revision: binding.revision,
        },
        currentVersion:
          state?.collaborationId === plan.id &&
          plan.state.generation === stage.generation &&
          task.inputVersion === stage.inputVersion &&
          task.contractVersion === stage.contractVersion &&
          task.authorizationVersion === stage.authorizationVersion,
        recallEligibility:
          stage.authorizationVersion === task.authorizationVersion
            ? 'AUTHORIZED'
            : 'AUTHORIZATION_CHANGED',
      });
    })
    .sort((a, b) => a.ordinal - b.ordinal);
  if (
    new Set(entries.map((entry) => entry.ordinal)).size !== entries.length ||
    entries.length > 1000
  )
    invalid('Historical stage ordinals are duplicated or exceed the task bound');
  return entries;
}

/** Read only registered, authorized stage IDs; a caller-supplied hash is never a storage capability. */
export function recallStagePages(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  raw: RecallRequest[],
  entries = stageHistory(store, task),
): StageRecallPage[] {
  const requests = z.array(UserStageRecallRequestSchema).max(4).parse(raw);
  if (
    requests.reduce((sum, request) => sum + request.maxBytes, 0) > 49152 ||
    new Set(requests.map((request) => `${request.stageId}:${request.offsetBytes}`)).size !==
      requests.length
  )
    invalid('Stage recall exceeds its page budget or repeats a page');
  return requests.map((request) => {
    const source = entries.find((entry) => entry.id === request.stageId);
    if (
      !source ||
      source.taskId !== task.id ||
      source.artifactHash !== request.expectedArtifactHash
    )
      invalid('Stage recall must name an exact registered stage in this task');
    if (source.recallEligibility !== 'AUTHORIZED')
      throw new HoraeError(
        'STAGE_RECALL_NOT_AUTHORIZED',
        'A changed authorization scope cannot redisclose historical stage content',
      );
    try {
      const plan = CollaborationPlanSchema.parse(
        store.getRecord('user-collaboration', source.planId),
      );
      const config = JSON.parse(artifacts.read(plan.configArtifactHash).toString('utf8')) as Record<
        string,
        unknown
      >;
      if (
        config.kind !== 'user-collaboration-config' ||
        config.id !== plan.id ||
        config.taskId !== task.id ||
        config.policyVersion !== plan.policyVersion ||
        config.rounds !== plan.rounds ||
        canonicalJson(config.primary) !== canonicalJson(plan.primary) ||
        canonicalJson(config.reviewer) !== canonicalJson(plan.reviewer)
      )
        throw new Error('Configuration original differs');
      const receipt = JSON.parse(
        artifacts.read(source.stageArtifactHash).toString('utf8'),
      ) as Record<string, unknown>;
      const binding = (source.phase === 'REVIEW' ? plan.reviewer : plan.primary).modelBinding;
      if (
        receipt.kind !== 'collaboration-stage' ||
        receipt.id !== source.id ||
        receipt.taskId !== task.id ||
        receipt.turnId !== source.turnId ||
        receipt.artifactHash !== source.artifactHash ||
        receipt.createdAt !== source.createdAt ||
        receipt.assurance !== 'model-proposal-not-independent-verification' ||
        canonicalJson(receipt.modelBinding) !== canonicalJson(binding) ||
        Object.entries(marker(source)).some(([key, value]) => receipt[key] !== value)
      )
        throw new Error('Stage receipt differs');
      const bytes = artifacts.read(source.artifactHash);
      if (bytes.length > 65536) throw new Error('Proposal original exceeds the contract bound');
      const proposal = WorkProposalSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (proposal.kind !== (source.phase === 'REVIEW' ? 'review' : 'candidate'))
        throw new Error('Stage kind differs');
      if (
        source.phase === 'REVIEW' &&
        canonicalJson(receipt.candidate) !==
          canonicalJson({
            turnId: proposal.review!.candidateTurnId,
            artifactHash: proposal.review!.candidateArtifactHash,
          })
      )
        throw new Error('Review target differs');
      if (
        source.phase === 'REVISE' &&
        (!proposal.reviewResponse ||
          (receipt.review as { artifactHash?: string } | null)?.artifactHash !==
            proposal.reviewResponse.reviewArtifactHash)
      )
        throw new Error('Revision target differs');
      // A revision depends on its pinned review; that review depends on its pinned
      // candidate. Follow the strictly decreasing ordinal chain (at most 17 stages).
      // This verifies originals without granting them acceptance authority.
      const target = (
        source.phase === 'REVIEW'
          ? receipt.candidate
          : source.phase === 'REVISE'
            ? receipt.review
            : null
      ) as { turnId: string; artifactHash: string } | null;
      if (source.phase === 'SOLVE') {
        if (receipt.candidate !== null || receipt.review !== null || proposal.reviewResponse)
          throw new Error('Initial solve has unexpected historical dependencies');
      } else {
        const dependency = entries.find(
          (entry) => entry.turnId === target?.turnId && entry.artifactHash === target?.artifactHash,
        );
        if (
          !dependency ||
          dependency.planId !== source.planId ||
          dependency.generation !== source.generation ||
          dependency.ordinal >= source.ordinal ||
          dependency.authorizationVersion !== source.authorizationVersion ||
          dependency.inputVersion !== source.inputVersion ||
          dependency.contractVersion !== source.contractVersion ||
          (source.phase === 'REVIEW'
            ? source.round === 1
              ? dependency.phase !== 'SOLVE' || dependency.round !== 1
              : dependency.phase !== 'REVISE' || dependency.round !== source.round - 1
            : dependency.phase !== 'REVIEW' || dependency.round !== source.round)
        )
          throw new Error('Pinned dependency does not belong to this stage chain');
        recallStagePages(
          store,
          artifacts,
          task,
          [
            {
              stageId: dependency.id,
              expectedArtifactHash: dependency.artifactHash,
              offsetBytes: 0,
              maxBytes: 4,
            },
          ],
          entries,
        );
        if (source.phase === 'REVIEW' && receipt.review !== null)
          throw new Error('Review has an unexpected previous review');
        if (source.phase === 'REVISE') {
          const reviewed = WorkProposalSchema.parse(
            JSON.parse(artifacts.read(dependency.artifactHash).toString('utf8')),
          );
          if (
            canonicalJson(receipt.candidate) !==
            canonicalJson({
              turnId: reviewed.review!.candidateTurnId,
              artifactHash: reviewed.review!.candidateArtifactHash,
            })
          )
            throw new Error('Revision and review disagree about the candidate');
          const ids = new Set(reviewed.review!.findings.map((finding) => finding.id));
          if (
            proposal.reviewResponse!.responses.length !== ids.size ||
            proposal.reviewResponse!.responses.some((response) => !ids.has(response.id))
          )
            throw new Error('Revision responses do not cover the pinned review');
        }
      }
      const offset = request.offsetBytes;
      if (offset >= bytes.length || (bytes[offset]! & 0xc0) === 0x80)
        invalid('Stage offset must start at a UTF-8 character within the original');
      let end = Math.min(bytes.length, offset + request.maxBytes);
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      const content = bytes.subarray(offset, end).toString('utf8');
      return StageRecallPageSchema.parse({
        source,
        authority: 'untrusted-historical-model-proposal',
        assurance: 'not-independent-verification-or-current-PASS',
        offsetBytes: offset,
        endOffsetBytes: end,
        totalBytes: bytes.length,
        nextOffsetBytes: end < bytes.length ? end : null,
        complete: offset === 0 && end === bytes.length,
        contentHash: hash(content),
        content,
      });
    } catch (error) {
      if (error instanceof HoraeError) throw error;
      throw new HoraeError(
        'STAGE_RECALL_ARTIFACT_INVALID',
        'Historical stage originals are missing, corrupt or inconsistent; no content was disclosed',
      );
    }
  });
}
