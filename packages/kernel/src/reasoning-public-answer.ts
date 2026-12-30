import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type {
  UserRunRecord,
  UserTaskState,
  UserTaskView,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import { publicAnswerForTurn } from './task-read-queries.js';
import { reasoningRequestActivity } from './reasoning-request-activity.js';
import { missingNumericAttribution } from '../../contracts/src/reasoning-history-index.js';

function deliveredRootRecord(unit: ReasoningWorkUnit, store: Store) {
  const dialogue = unit.dialogue;
  const receipt = dialogue?.directed?.use;
  if (
    !dialogue?.directed ||
    (unit.consumer?.scopeId ?? 'root') !== 'root' ||
    (receipt &&
      (receipt.workUnitId !== unit.workUnitId ||
        receipt.reportArtifactHash !== dialogue.reportArtifactHash)) ||
    !dialogue.deliveredTurnId ||
    dialogue.directed?.issuedTurnId !== dialogue.deliveredTurnId
  )
    return;
  const turn = store.getRecord<UserTurnRecord>('user-turn', dialogue.deliveredTurnId);
  if (
    !turn ||
    turn.taskId !== unit.taskId ||
    turn.status !== 'SETTLED' ||
    turn.dialogueReportWorkUnitId !== unit.workUnitId ||
    (turn.proposalKind != null && turn.proposalKind !== 'candidate')
  )
    return;
  return publicAnswerForTurn(store, turn);
}

export function deliveredRootAnswer(
  unit: ReasoningWorkUnit,
  store: Store,
  artifacts: Pick<ArtifactStore, 'has'>,
) {
  const answer = deliveredRootRecord(unit, store);
  if (answer && artifacts.has(answer.artifactHash))
    return {
      kind: 'MESSAGE' as const,
      taskId: unit.taskId,
      messageId: answer.id,
      sequence: answer.sequence,
      artifactHash: answer.artifactHash,
    };
}

type ManualRequest = NonNullable<UserTaskView['messages'][number]['reportRequest']>;
interface LatestDialogueContext {
  run: UserRunRecord | null;
  turn: UserTurnRecord | undefined;
  previous: UserTurnRecord | undefined;
  correction: UserTaskState['dialogueAttributionCorrection'];
  manifest: UserTaskView['instructionManifest'];
}

/** A prose answer can describe two perspectives even when only the root model ran. */
function directDialogueAnswerId(
  store: Store,
  { run, turn, previous, correction, manifest }: LatestDialogueContext,
) {
  if (
    !run ||
    run.state !== 'STOPPED' ||
    run.reason !== 'DELIVERED' ||
    !turn ||
    turn.status !== 'SETTLED' ||
    turn.runId !== run.id ||
    turn.taskId !== run.taskId ||
    turn.reasoning ||
    turn.reasoningAdvisory ||
    turn.collaboration ||
    turn.duringDialogue ||
    turn.dialogueReportWorkUnitId ||
    turn.legacyDialogueReportWorkUnitId ||
    !manifest ||
    manifest.taskId !== turn.taskId ||
    manifest.turnId !== turn.id ||
    manifest.inputVersion !== turn.inputVersion ||
    manifest.contractVersion !== turn.contractVersion
  )
    return;
  // A withheld participation claim may be followed by one direct reply in the same run.
  const corrected =
    run.stepsAllocated === 2 &&
    previous?.status === 'SETTLED' &&
    previous.taskId === turn.taskId &&
    previous.runId === run.id &&
    previous.inputVersion === turn.inputVersion &&
    previous.contractVersion === turn.contractVersion &&
    previous.ordinal + 1 === turn.ordinal &&
    correction?.ordinal === previous.ordinal &&
    correction.inputVersion === turn.inputVersion &&
    correction.contractVersion === turn.contractVersion;
  if (
    !corrected &&
    (run.stepsAllocated !== 1 || !manifest.modules.some(({ id }) => id === 'dialogue-request'))
  )
    return;
  const participated = store.db
    .prepare(
      `SELECT 1 FROM records WHERE kind='reasoning-work-unit' AND json_extract(json,'$.taskId')=?
     AND json_type(json,'$.dialogue')='object'
     AND (json_extract(json,'$.sourceRunId')=? OR json_extract(json,'$.sourceRunId') IS NULL) LIMIT 1`,
    )
    .get(turn.taskId, run.id);
  if (!participated) return publicAnswerForTurn(store, turn)?.id;
}

/** Attach verified dialogue provenance to the page of public messages being read. */
export function withDialogueMessageSources(
  store: Store,
  taskId: string,
  page: UserTaskView['messages'],
  latest: LatestDialogueContext,
) {
  const requests = new Map<string, ManualRequest>();
  if (page.some((m) => m.kind === 'request_reasoning'))
    page = page.map((message) => {
      const activity = reasoningRequestActivity(store, message);
      return activity ? { ...message, reasoningRequestActivity: activity } : message;
    });
  const candidates = page.filter(
    (m) =>
      m.turnId &&
      m.role === 'assistant' &&
      !m.internal &&
      (m.kind === 'answer' || m.kind === 'candidate'),
  );
  if (!candidates.length) return page;
  const directReplyId = candidates.some((message) => message.turnId === latest.turn?.id)
    ? directDialogueAnswerId(store, latest)
    : undefined;
  const turns = store.db
    .prepare<string[], { workUnitId: string }>(
      `SELECT json_extract(json,'$.dialogueReportWorkUnitId') AS workUnitId FROM records
     WHERE kind='user-turn' AND id IN (${candidates.map(() => '?').join(',')})
       AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.dialogueReportWorkUnitId') IS NOT NULL`,
    )
    .all(...candidates.map((m) => m.turnId!), taskId);
  for (const { workUnitId } of turns) {
    const unit = store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', workUnitId);
    if (
      !unit ||
      unit.workUnitId !== workUnitId ||
      unit.taskId !== taskId ||
      unit.origin !== 'MANUAL' ||
      unit.autoTriggerId
    )
      continue;
    const answer = deliveredRootRecord(unit, store);
    // presentUserMessages has already verified each visible message's artifact bytes.
    const matches =
      answer &&
      candidates.some(
        (m) =>
          m.id === answer.id &&
          m.sequence === answer.sequence &&
          m.artifactHash === answer.artifactHash,
      );
    if (matches && unit.dialogue?.reportArtifactHash)
      requests.set(answer.id, {
        workUnitId,
        question: unit.question,
        reportArtifactHash: unit.dialogue.reportArtifactHash,
        ...(missingNumericAttribution(unit) ? { numericUnconfirmed: true } : {}),
      });
  }
  return requests.size || directReplyId
    ? page.map((message) => {
        const reportRequest = requests.get(message.id);
        if (reportRequest) return { ...message, reportRequest };
        return message.id === directReplyId
          ? { ...message, directDialogueReply: true as const }
          : message;
      })
    : page;
}
