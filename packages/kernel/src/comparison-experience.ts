import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { CoordinationProposal } from '../../contracts/src/delegation.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { EvaluationReport } from '../../contracts/src/runtime-learning.js';
import type { EvaluationTrialReceipt } from './evaluation-trials.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ObjectAuthority } from './object-state.js';
import { CoordinationValidationAuthority } from './coordination-validation.js';
import { memoryObservationKeys } from './memory-observations.js';
type Action = NonNullable<CoordinationProposal['comparisons']>[number];
interface Prediction {
  taskId: string;
  scopeId: string | null;
  operationId: string;
  sequence: number;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  priorOperationIds: string[];
  artifactHash: string;
  action: Extract<Action, { kind: 'PREDICT' }>;
}
interface Result {
  taskId: string;
  comparisonId: string;
  operationId: string;
  artifactHash: string;
  candidateId: string | null;
  sourceKeys: string[];
  confirmation: 'PENDING_CONFIRMATION';
  action: Extract<Action, { kind: 'RESULT' }>;
  actual: ReturnType<ComparisonExperienceAuthority['cost']>;
  measurement: ReturnType<CoordinationValidationAuthority['measurement']>;
}
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
/** Extends memory comparisons; publication still uses the existing source-bound memory path. */
export class ComparisonExperienceAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  cost(taskId: string, operationIds: string[]) {
    const operations = this.store
      .recordsForTask<Operation>('operation', taskId)
      .filter((o) => operationIds.includes(o.id));
    const jobs = this.store
      .recordsForTask<import('../../contracts/src/user-execution.js').ExecutionJob>(
        'execution-job',
        taskId,
      )
      .filter(
        (j) =>
          this.store.getRecord<{ sourceOperationId: string }>('user-tool-request', j.toolRequestId)
            ?.sourceOperationId &&
          operationIds.includes(
            this.store.getRecord<{ sourceOperationId: string }>(
              'user-tool-request',
              j.toolRequestId,
            )!.sourceOperationId,
          ),
      );
    return {
      operationIds,
      calls: operations.filter((o) => o.status !== 'ADMITTED' && o.status !== 'CANCELLED').length,
      actualCost: operations.some((o) => o.actualCost === null && o.status !== 'CANCELLED')
        ? null
        : operations.reduce((n, o) => n + (o.actualCost ?? 0), 0),
      executionJobIds: jobs.map((j) => j.id),
      executionMs: jobs.reduce(
        (n, j) =>
          n +
          (j.observation?.finishedAt && j.observation.startedAt
            ? Math.max(
                0,
                Date.parse(j.observation.finishedAt) - Date.parse(j.observation.startedAt),
              )
            : 0),
        0,
      ),
    };
  }
  apply(
    task: Task,
    scopeId: string | null,
    operationId: string,
    actions: NonNullable<CoordinationProposal['comparisons']>,
  ) {
    for (const action of actions) {
      const key = `${task.id}:${action.id}`,
        prior = this.store.getRecord<Prediction>('memory-comparison-prediction', key);
      if (action.kind === 'PREDICT') {
        if (prior) {
          if (canonicalJson(prior.action) !== canonicalJson(action))
            throw new HoraeError(
              'PREDICTION_IMMUTABLE',
              'The original prediction cannot be rewritten after outcomes',
            );
          continue;
        }
        if (action.baselineCandidateId) {
          const baseline = this.store.getRecord<CandidateVersion>(
            'candidate-version',
            action.baselineCandidateId,
          );
          if (!baseline || baseline.taskId !== task.id || (scopeId && baseline.scopeId !== scopeId))
            throw new HoraeError('COMPARISON_BASELINE_INVALID', 'Use a readable existing baseline');
        }
        const artifactHash = this.artifacts.put(
          canonicalJson({ taskId: task.id, scopeId, operationId, action }),
        ).hash;
        const sequence = this.store.appendEvent({
          taskId: task.id,
          type: 'ComparisonPredicted',
          payload: { comparisonId: action.id, artifactHash, operationId },
        });
        const prediction: Prediction = {
          taskId: task.id,
          scopeId,
          operationId,
          sequence,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          authorizationVersion: task.authorizationVersion,
          artifactHash,
          action,
          priorOperationIds: this.store
            .recordsForTask<Operation>('operation', task.id)
            .filter((o) => o.id !== operationId)
            .map((o) => o.id),
        };
        this.store.putRecord('memory-comparison-prediction', key, prediction);
        new ObjectAuthority(this.store, this.artifacts).index(
          task,
          scopeId,
          operationId,
          artifactHash,
          'tool-result',
          'comparison-prediction.json',
        );
      } else {
        if (!prior || prior.scopeId !== scopeId)
          throw new HoraeError(
            'COMPARISON_PREDICTION_REQUIRED',
            'Register the baseline and prediction before the attempt',
          );
        const candidate = action.candidateId
          ? this.store.getRecord<CandidateVersion>('candidate-version', action.candidateId)
          : null;
        if (
          action.candidateId &&
          (!candidate ||
            candidate.taskId !== task.id ||
            (scopeId && candidate.scopeId !== scopeId) ||
            candidate.createdSequence <= prior.sequence)
        )
          throw new HoraeError(
            'COMPARISON_RESULT_ORDER',
            'Result must name a candidate produced after the prediction',
          );
        const originals = action.sourceObjectIds.map((id) => {
          const object = this.store.getRecord<{ ref: { version: string } }>('runtime-object', id);
          if (!object) throw new HoraeError('OBJECT_NOT_FOUND', 'Comparison source is unavailable');
          return new ObjectAuthority(this.store, this.artifacts).get(
            task,
            scopeId,
            id,
            object.ref.version,
          ).version;
        });
        const operations = this.store
          .recordsForTask<ModelExecutionRecord>('model-execution', task.id)
          .filter((e) => !prior.priorOperationIds.includes(e.operationId));
        const sourceKeys = memoryObservationKeys(this.store, this.artifacts, originals);
        const data = {
          taskId: task.id,
          comparisonId: action.id,
          operationId,
          candidateId: action.candidateId,
          sourceKeys,
          action,
          confirmation: 'PENDING_CONFIRMATION' as const,
          actual: this.cost(
            task.id,
            operations.map((e) => e.operationId),
          ),
          measurement: candidate
            ? new CoordinationValidationAuthority(this.store, this.artifacts).measurement(
                task,
                candidate,
              )
            : null,
        };
        const artifactHash = this.artifacts.put(canonicalJson(data)).hash;
        this.store.putRecord('memory-comparison-result', hash([key, artifactHash]), {
          ...data,
          artifactHash,
        } satisfies Result);
        new ObjectAuthority(this.store, this.artifacts).index(
          task,
          scopeId,
          operationId,
          artifactHash,
          'tool-result',
          'comparison-result.json',
        );
      }
    }
  }
  view(task: Task, scopeId: string | null) {
    return this.store
      .recordsForTask<Prediction>('memory-comparison-prediction', task.id)
      .filter((p) => scopeId === null || p.scopeId === scopeId)
      .slice(-16)
      .map((p) => {
        const confirmations = this.store
          .listRecords<EvaluationReport>('evaluation-report')
          .filter(
            (report) =>
              report.runBound &&
              report.eligibleForDefault &&
              report.protocolPassed &&
              report.purpose === 'MODEL_QUALITY' &&
              report.split === 'CONFIRMATION' &&
              !report.criticalRegressions.length &&
              report.lower95 > 0,
          )
          .flatMap((report) =>
            report.outcomes
              .filter((o) => o.policyHash === report.candidateHash)
              .flatMap((o) => {
                const receipt = this.store.getRecord<EvaluationTrialReceipt>(
                  'evaluation-trial-receipt',
                  o.receiptHash,
                );
                if (
                  !receipt ||
                  receipt.trial.taskId === p.taskId ||
                  receipt.trial.comparisonPredictionHash !== p.artifactHash ||
                  canonicalJson(receipt) !== this.artifacts.read(o.receiptHash).toString('utf8')
                )
                  return [];
                return [
                  {
                    taskId: receipt.trial.taskId,
                    trialId: receipt.trial.id,
                    receiptHash: o.receiptHash,
                    status: o.status,
                  },
                ];
              }),
          );
        const results = this.store
          .recordsForTask<Result>('memory-comparison-result', task.id)
          .filter((r) => r.comparisonId === p.action.id);
        const observationKeys = new Set(
          results.flatMap((r) => r.sourceKeys.filter((k) => k.startsWith('observation:'))),
        );
        return {
          prediction: p,
          results,
          uniqueObservationCount: observationKeys.size,
          independentConfirmations: new Set(confirmations.map((c) => c.taskId)).size,
          confirmations,
          reuseStatus:
            p.inputVersion !== task.inputVersion ||
            p.contractVersion !== task.contractVersion ||
            p.authorizationVersion !== task.authorizationVersion
              ? 'REVALIDATE_CHANGED_CONDITIONS'
              : confirmations.length
                ? 'CONFIRMED_IN_RECORDED_CONDITIONS'
                : 'PENDING_CONFIRMATION',
          instruction:
            'Read the applicable and excluded conditions, failures and confounds. Replays and summaries do not add independent confirmations. Publish reusable findings through source-bound task memory and the existing project experience review.',
        };
      });
  }
}
