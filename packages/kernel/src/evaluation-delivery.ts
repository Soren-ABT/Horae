import { findTaskRun } from './task-run-record.js';
import { canonicalJson, HoraeError, type Operation, type Task } from '../../contracts/src/index.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type {
  UserMessageRecord,
  UserTaskState,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type {
  EvaluationTrial,
  EvaluationTerminal,
  EvaluationTrialReceipt,
} from './evaluation-trials.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';

interface AnswerFacts {
  taskId: string;
  operationId: string;
  terminal: boolean;
  hasErrors: boolean;
  reason: string;
  responseArtifactHash?: string;
  candidateArtifactHash?: string;
  nativeCompletionHash?: string;
}
export interface PlainDelivery {
  turnId: string;
  operationId: string;
  artifactHash: string;
}

export function selectedTrialCandidate(
  store: Store,
  trial: EvaluationTrial,
  chosen: UserTaskState['candidate'],
) {
  const predicate = chosen
    ? "json_extract(json,'$.turnId')=? AND json_extract(json,'$.artifactHash')=? ORDER BY id"
    : "json_extract(json,'$.createdSequence')>=? ORDER BY json_extract(json,'$.createdSequence') DESC,id";
  return store.db
    .prepare<Array<string | number>, Pick<CandidateVersion, 'id' | 'turnId' | 'artifactHash'>>(
      `SELECT json_extract(json,'$.id') AS id,json_extract(json,'$.turnId') AS turnId,
     json_extract(json,'$.artifactHash') AS artifactHash FROM records
     WHERE kind='candidate-version' AND json_type(json,'$.scopeId')='null'
       AND json_extract(json,'$.taskId')=? AND ${predicate} LIMIT 1`,
    )
    .get(trial.taskId, ...(chosen ? [chosen.turnId, chosen.artifactHash] : [trial.startSequence]));
}

/** A null candidate identifies a plain answer. Older receipts omitted the selection field. */
export function gradedCandidate(
  store: Store,
  receipt: EvaluationTrialReceipt,
): CandidateVersion | undefined {
  if (!receipt.outputHash || receipt.selectedCandidateId === null) return;
  if (receipt.selectedCandidateId !== undefined) {
    const row = store.getRecord<CandidateVersion>('candidate-version', receipt.selectedCandidateId);
    if (
      row?.id === receipt.selectedCandidateId &&
      row.taskId === receipt.trial.taskId &&
      row.scopeId === null &&
      row.artifactHash === receipt.outputHash &&
      (receipt.selectedTurnId === undefined || row.turnId === receipt.selectedTurnId)
    )
      return row;
    return;
  }
  const matches = store.db
    .prepare<[string, string, string | null, string | null], { json: string }>(
      `
    SELECT json FROM records WHERE kind='candidate-version' AND json_extract(json,'$.taskId')=?
      AND json_type(json,'$.scopeId')='null' AND json_extract(json,'$.artifactHash')=?
      AND (? IS NULL OR json_extract(json,'$.turnId')=?) ORDER BY id LIMIT 2
  `,
    )
    .all(
      receipt.trial.taskId,
      receipt.outputHash,
      receipt.selectedTurnId ?? null,
      receipt.selectedTurnId ?? null,
    );
  return matches.length === 1 ? (JSON.parse(matches[0]!.json) as CandidateVersion) : undefined;
}

/** Preserve the original selected-operation/prefix checks and explicitly prove plain outputs. */
export function assertEvaluationOutputBinding(
  store: Store,
  artifacts: ArtifactStore,
  trial: EvaluationTrial,
  outputHash: string | null,
  terminal: EvaluationTerminal | undefined,
  operations: Operation[],
  prefixOperationIds: string[] | undefined,
): void {
  if (!outputHash) return;
  if (terminal?.selectedCandidateId) {
    const selected = store.getRecord<CandidateVersion>(
      'candidate-version',
      terminal.selectedCandidateId,
    );
    if (
      selected?.id === terminal.selectedCandidateId &&
      selected.taskId === trial.taskId &&
      selected.scopeId === null &&
      selected.turnId === terminal.selectedTurnId &&
      selected.artifactHash === outputHash
    ) {
      const operation =
        operations.find((op) => op.id === selected.operationId) ??
        (prefixOperationIds?.includes(selected.operationId)
          ? store.getRecord<Operation>('operation', selected.operationId)
          : null);
      if (
        operation?.taskId === trial.taskId &&
        operation.status === 'SUCCEEDED' &&
        operation.artifactHash === outputHash
      )
        return;
    }
  } else {
    if (
      operations.some(
        (op) =>
          op.taskId === trial.taskId && op.artifactHash === outputHash && op.status === 'SUCCEEDED',
      )
    )
      return;
    const answer = observedPlainDelivery(store, artifacts, trial);
    if (answer?.artifactHash === outputHash && answer.turnId === terminal?.selectedTurnId) return;
  }
  throw new HoraeError(
    'EVAL_OUTPUT_BINDING',
    'The selected output was not produced by this real trial',
  );
}

/** Exposure uses the proven producer operation, independently of semantic correctness. */
export function selectedDeliveryContext(
  store: Store,
  artifacts: ArtifactStore,
  receipt: EvaluationTrialReceipt,
  candidate: CandidateVersion | undefined,
): RuntimeContextView | null {
  const answer =
    !candidate && !receipt.selectedCandidateId
      ? observedPlainDelivery(store, artifacts, receipt.trial)
      : null;
  const operationId =
    candidate?.artifactHash === receipt.outputHash
      ? candidate.operationId
      : answer?.artifactHash === receipt.outputHash && answer.turnId === receipt.selectedTurnId
        ? answer.operationId
        : null;
  const view = operationId
    ? store.getRecord<RuntimeContextView>('runtime-context-view', operationId)
    : null;
  return view?.taskId === receipt.trial.taskId &&
    view.operationId === operationId &&
    view.scopeId === null &&
    view.turnId === (candidate?.turnId ?? answer?.turnId)
    ? view
    : null;
}

/** Prove the actual root answer, without manufacturing a candidate or a semantic verdict. */
export function observedPlainDelivery(
  store: Store,
  artifacts: ArtifactStore,
  trial: EvaluationTrial,
): PlainDelivery | null {
  const task = store.getRecord<Task>('task', trial.taskId),
    state = store.getRecord<UserTaskState>('user-state', trial.taskId),
    run = findTaskRun(store, trial.taskId, trial.runId);
  if (
    !task ||
    state?.runId !== trial.runId ||
    !run ||
    run.inputVersion !== trial.inputVersion ||
    run.contractVersion !== trial.contractVersion ||
    run.state !== 'STOPPED' ||
    run.reason !== 'DELIVERED' ||
    task.status !== 'READY' ||
    task.inputVersion !== trial.inputVersion ||
    task.contractVersion !== trial.contractVersion ||
    task.authorizationVersion !== trial.authorizationVersion
  )
    return null;
  const answers = store.db
    .prepare<[string, number], { json: string }>(
      `
    SELECT json FROM events WHERE task_id=? AND type='UserProposalRecorded' AND seq>?
      AND json_extract(json,'$.detail.kind')='answer' AND json_extract(json,'$.detail.runState')='STOPPED'
    ORDER BY seq DESC
  `,
    )
    .iterate(trial.taskId, trial.startSequence);
  for (const event of answers) {
    const detail = (
      JSON.parse(event.json) as {
        detail?: {
          kind?: string;
          runState?: string;
          messageId?: string;
          turnId?: string;
          operationId?: string;
        };
      }
    )?.detail;
    if (!detail?.messageId || !detail.turnId || !detail.operationId) continue;
    const message = store.getRecord<UserMessageRecord>('user-message', detail.messageId),
      turn = store.getRecord<UserTurnRecord>('user-turn', detail.turnId),
      operation = store.getRecord<Operation>('operation', detail.operationId),
      execution = store.getRecord<ModelExecutionRecord>('model-execution', detail.operationId),
      facts = store.getRecord<AnswerFacts>('model-result', detail.operationId);
    if (
      !message ||
      !turn ||
      !operation ||
      !execution ||
      !facts ||
      message.taskId !== task.id ||
      message.role !== 'assistant' ||
      message.kind !== 'answer' ||
      message.internal ||
      message.turnId !== turn.id ||
      message.operationId !== operation.id ||
      turn.taskId !== task.id ||
      turn.runId !== trial.runId ||
      turn.status !== 'SETTLED' ||
      turn.proposalKind !== null ||
      turn.reasoning ||
      turn.collaboration ||
      turn.operationId !== operation.id ||
      operation.taskId !== task.id ||
      operation.capability !== 'model.generate' ||
      operation.status !== 'SUCCEEDED' ||
      operation.actualCost === null ||
      operation.authorizationVersion !== trial.authorizationVersion ||
      execution.taskId !== task.id ||
      execution.operationId !== operation.id ||
      execution.turnId !== turn.id ||
      execution.consumer?.taskId !== task.id ||
      execution.consumer.runId !== trial.runId ||
      execution.consumer.scopeId !== null ||
      execution.consumer.workUnitId !== null ||
      [message, turn, operation, execution].some(
        (value) =>
          value.inputVersion !== trial.inputVersion ||
          value.contractVersion !== trial.contractVersion,
      ) ||
      facts.taskId !== task.id ||
      facts.operationId !== operation.id ||
      !facts.terminal ||
      facts.hasErrors ||
      facts.reason !== 'complete' ||
      !facts.responseArtifactHash ||
      message.artifactHash !== facts.responseArtifactHash ||
      turn.responseArtifactHash !== (facts.candidateArtifactHash ?? facts.responseArtifactHash) ||
      (operation.artifactHash ?? null) !== (facts.candidateArtifactHash ?? null)
    )
      continue;
    const original = artifacts.read(facts.responseArtifactHash).toString('utf8');
    if (!original.trim()) continue;
    if (facts.nativeCompletionHash) {
      const completion = JSON.parse(
        artifacts.read(facts.nativeCompletionHash).toString('utf8'),
      ) as { calls?: unknown[] };
      if (!Array.isArray(completion.calls) || completion.calls.length) continue;
    }
    if (facts.candidateArtifactHash) {
      let normalized: string;
      try {
        normalized = canonicalJson(JSON.parse(original));
      } catch {
        continue;
      }
      if (artifacts.read(facts.candidateArtifactHash).toString('utf8') !== normalized) continue;
    }
    return {
      turnId: turn.id,
      operationId: operation.id,
      artifactHash: facts.candidateArtifactHash ?? facts.responseArtifactHash,
    };
  }
  return null;
}
