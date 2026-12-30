import { z } from 'zod';
import { ListUserReasoningInputSchema, type ReasoningWorkUnit } from './reasoning-assist.js';
import type { DialoguePhase, DialogueReport, DialogueStageReport } from './reasoning-dialogue.js';

export const GetUserReasoningHistoryInputSchema = ListUserReasoningInputSchema.extend({
  latestPage: z.boolean().optional(),
});

type HistoryFlag = boolean | 0 | 1 | null;

/** A delivered answer without a validated receipt must not imply numeric agreement. */
export function missingNumericAttribution(unit: ReasoningWorkUnit) {
  const dialogue = unit.dialogue;
  if (
    !dialogue?.directed ||
    dialogue.directed.use ||
    !dialogue.deliveredTurnId ||
    dialogue.directed.issuedTurnId !== dialogue.deliveredTurnId ||
    dialogue.outcome?.kind !== 'CONVERGED'
  )
    return false;
  const report = dialogue.outcome.report;
  return (
    report.stage?.state === 'READY' &&
    report.stage.proposal.items.some(
      (item) =>
        item.status === 'ANSWERED' &&
        !!item.resultRef &&
        report.intent?.numericRequirements?.includes(item.requirement) &&
        report.accepted?.includes(item.resultRef),
    )
  );
}
export type ReasoningHistoryFields = Pick<
  ReasoningWorkUnit,
  'workUnitId' | 'question' | 'state' | 'waitReason'
> & {
  origin?: ReasoningWorkUnit['origin'] | null;
  phase?: DialoguePhase | null | undefined;
  directed: HistoryFlag;
  routing: HistoryFlag;
  independent: HistoryFlag;
  discussion: HistoryFlag;
  verifying: HistoryFlag;
  completion?: DialogueReport['completion'] | null | undefined;
  limitReason?: DialogueReport['limitReason'] | null;
  delivered: HistoryFlag;
  stageState?: DialogueStageReport['state'] | null | undefined;
  actionKind?: DialogueStageReport['proposal']['actionKind'] | null | undefined;
};

/** Both the SQLite projection and the open conversation use these visibility rules. */
export function reasoningHistoryFromFields(fields: ReasoningHistoryFields) {
  const { workUnitId, question, origin, state, waitReason } = fields;
  return {
    workUnitId,
    question,
    ...(origin ? { origin } : {}),
    state,
    waitReason,
    ...(fields.phase
      ? {
          dialogue: {
            phase: fields.phase,
            directed: !!fields.directed,
            routing: !!fields.routing,
            independent: !!fields.independent,
            discussion: !!fields.discussion,
            verifying: !!fields.verifying,
            ...(fields.completion === 'CONVERGED' || fields.completion === 'LIMITED'
              ? {
                  report: {
                    limited: fields.completion === 'LIMITED',
                    roundLimit: fields.limitReason === 'ROUND_LIMIT',
                    ...(fields.limitReason === 'UNREVIEWED_INPUT' ? { unreviewedInput: true } : {}),
                    delivered: !!fields.delivered,
                    ...(fields.stageState && fields.actionKind
                      ? {
                          stage: {
                            state: fields.stageState,
                            actionKind: fields.actionKind,
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

export function reasoningHistoryItem(unit: ReasoningWorkUnit) {
  const { workUnitId, question, origin, state, waitReason, dialogue } = unit;
  const outcome = dialogue?.outcome;
  const report =
    outcome?.kind === 'LIMITED' || outcome?.kind === 'CONVERGED' ? outcome.report : undefined;
  const completion =
    outcome?.kind === 'LIMITED' || outcome?.kind === 'CONVERGED' ? outcome.kind : undefined;
  return reasoningHistoryFromFields({
    workUnitId,
    question,
    origin,
    state,
    waitReason,
    phase: dialogue?.phase,
    directed: !!dialogue?.directed,
    routing: !!dialogue?.directed?.routing,
    independent: dialogue?.rounds.at(-1)?.independent === true,
    discussion: !!dialogue?.discussion,
    verifying: !!dialogue?.verification && outcome?.kind === 'CONVERGED',
    completion: dialogue?.reportArtifactHash ? completion : undefined,
    limitReason: report?.limitReason,
    delivered: !!dialogue?.deliveredTurnId,
    stageState: report?.stage?.state,
    actionKind: report?.stage?.proposal.actionKind,
  });
}

export type ReasoningHistoryItem = ReturnType<typeof reasoningHistoryItem>;
export interface UserReasoningHistory {
  units: ReasoningHistoryItem[];
  total: number;
  offset: number;
  nextOffset: number | null;
  latestId: string | null;
  hasAutomaticTriggers?: boolean;
}
