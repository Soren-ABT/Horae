import { z } from 'zod';
import type { DialogueRound } from '../../contracts/src/reasoning-dialogue.js';
import type {
  RetentionArtifactFormat,
  RetentionPolicyResult,
} from './artifact-retention-policy.js';
import { Hash, result, link } from './retention-execution-types.js';
import * as S from './retention-reasoning-schemas.js';
export type ReasoningRetentionArtifactFormat =
  | 'reasoning-config'
  | 'reasoning-report'
  | 'reasoning-check'
  | 'reasoning-handoff'
  | 'reasoning-adoption'
  | 'reasoning-disposition'
  | 'reasoning-auto-trigger'
  | 'reasoning-policy'
  | 'reasoning-execution-config';
export function reasoningEdges(
  hash: string | null | undefined,
  format: RetentionArtifactFormat | ReasoningRetentionArtifactFormat,
  path: string,
) {
  return hash ? [{ hash: Hash.parse(hash), format: format as RetentionArtifactFormat, path }] : [];
}
export function reasoningCheckReferences(value: z.infer<typeof S.CheckBody>) {
  return result(
    reasoningEdges(value.candidateArtifactHash, 'model-output', 'candidateArtifactHash'),
  );
}
export function reasoningHandoffReferences(value: z.infer<typeof S.HandoffBody>) {
  return result([
    ...reasoningEdges(value.reportArtifactHash, 'reasoning-report', 'reportArtifactHash'),
    ...reasoningEdges(value.candidateArtifactHash, 'model-output', 'candidateArtifactHash'),
    ...reasoningEdges(value.sourceRevisionHash, 'workspace-revision', 'sourceRevisionHash'),
    ...value.checks.flatMap((check, index) =>
      reasoningEdges(check.artifactHash, 'reasoning-check', `checks[${index}].artifactHash`),
    ),
  ]);
}
export function reasoningAdvisoryReferences(value: z.infer<typeof S.Advisory>) {
  return result(
    [
      ...reasoningEdges(value.reportArtifactHash, 'reasoning-report', 'reportArtifactHash'),
      ...reasoningEdges(value.candidateArtifactHash, 'model-output', 'candidateArtifactHash'),
      ...reasoningEdges(
        value.disposition?.artifactHash,
        'reasoning-disposition',
        'disposition.artifactHash',
      ),
    ],
    [],
    [
      ...link('reasoning-work-unit', value.workUnitId, 'workUnitId'),
      ...link('reasoning-auto-trigger', value.triggerId, 'triggerId'),
      ...link('operation', value.responseOperationId, 'responseOperationId'),
    ],
  );
}
function dialogueRoundEdges(round: DialogueRound, path: string) {
  return [
    ...reasoningEdges(round.snapshotHash, 'reasoning-dialogue-history', `${path}.snapshotHash`),
    ...(['A', 'B'] as const).flatMap((seat) =>
      reasoningEdges(
        round.replies[seat]?.artifactHash,
        'model-output',
        `${path}.replies.${seat}.artifactHash`,
      ),
    ),
  ];
}

export function reasoningUnitReferences(value: z.infer<typeof S.WorkUnit>): RetentionPolicyResult {
  return result(
    [
      ...reasoningEdges(value.configArtifactHash, 'reasoning-config', 'configArtifactHash'),
      ...reasoningEdges(value.sourceRevisionHash, 'workspace-revision', 'sourceRevisionHash'),
      ...(value.target.kind === 'ROOT'
        ? []
        : reasoningEdges(
            value.target.artifactHash,
            value.target.kind === 'CANDIDATE' ? 'model-output' : 'opaque',
            'target.artifactHash',
          )),
      ...reasoningEdges(
        value.executionPlan?.configArtifactHash,
        'reasoning-execution-config',
        'executionPlan.configArtifactHash',
      ),
      ...reasoningEdges(
        value.execution?.configArtifactHash,
        'reasoning-execution-config',
        'execution.configArtifactHash',
      ),
      ...reasoningEdges(
        value.dialogue?.admissionHistoryHash,
        'reasoning-dialogue-history',
        'dialogue.admissionHistoryHash',
      ),
      ...reasoningEdges(
        value.dialogue?.reportArtifactHash,
        'reasoning-dialogue-report',
        'dialogue.reportArtifactHash',
      ),
      ...reasoningEdges(
        value.dialogue?.verification?.result?.artifactHash,
        'model-output',
        'dialogue.verification.result.artifactHash',
      ),
      ...(value.dialogue?.rounds ?? []).flatMap((round, index) =>
        dialogueRoundEdges(round, `dialogue.rounds[${index}]`),
      ),
      ...(value.dialogue?.directed?.decisions ?? []).flatMap((d, i) =>
        reasoningEdges(
          d.artifactHash,
          'model-output',
          `dialogue.directed.decisions[${i}].artifactHash`,
        ),
      ),
      ...(value.dialogueInterventions ?? []).flatMap((intervention, index) => {
        const path = `dialogueInterventions[${index}]`;
        return [
          ...(intervention.interrupted ?? []).flatMap((round, i) =>
            dialogueRoundEdges(round, `${path}.interrupted[${i}]`),
          ),
          ...reasoningEdges(
            intervention.verification?.artifactHash,
            'model-output',
            `${path}.verification.artifactHash`,
          ),
          ...intervention.rounds.flatMap((round, index) =>
            dialogueRoundEdges(round, `${path}.rounds[${index}]`),
          ),
        ];
      }),
      ...(['A', 'B'] as const).flatMap((seat) =>
        (value.dialogue?.reads?.[seat]?.pages ?? []).flatMap((page, index) =>
          reasoningEdges(
            page.artifactHash,
            'opaque',
            `dialogue.reads.${seat}.pages[${index}].artifactHash`,
          ),
        ),
      ),
      ...reasoningEdges(value.candidate?.artifactHash, 'model-output', 'candidate.artifactHash'),
      ...reasoningEdges(
        value.candidate?.reportArtifactHash,
        'reasoning-report',
        'candidate.reportArtifactHash',
      ),
      ...value.checks.flatMap((check, index) =>
        reasoningEdges(check.artifactHash, 'reasoning-check', `checks[${index}].artifactHash`),
      ),
      ...(value.userMessages ?? []).flatMap((message, index) =>
        reasoningEdges(message.artifactHash, 'opaque', `userMessages[${index}].artifactHash`),
      ),
      ...(value.recallReasoningStages ?? []).flatMap((stage, index) =>
        reasoningEdges(
          stage.expectedArtifactHash,
          'model-output',
          `recallReasoningStages[${index}].expectedArtifactHash`,
        ),
      ),
      ...(value.recallSources ?? []).flatMap((source, index) =>
        reasoningEdges(
          source.expectedArtifactHash,
          'opaque',
          `recallSources[${index}].expectedArtifactHash`,
        ),
      ),
      ...(value.recallStages ?? []).flatMap((source, index) =>
        reasoningEdges(
          source.expectedArtifactHash,
          'model-output',
          `recallStages[${index}].expectedArtifactHash`,
        ),
      ),
      ...(
        ['initialCandidateRef', 'actorCandidateRef', 'critiqueRef', 'synthesisRef'] as const
      ).flatMap((field) =>
        reasoningEdges(
          value.executionState?.[field]?.artifactHash,
          'model-output',
          `executionState.${field}.artifactHash`,
        ),
      ),
      ...value.checks.flatMap((check) => reasoningCheckReferences(check).edges),
    ],
    [],
    link('reasoning-auto-trigger', value.autoTriggerId, 'autoTriggerId'),
  );
}
