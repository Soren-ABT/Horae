import { traceCandidateRecords } from '../../storage/src/evaluation-trace-records.js';
import {
  experimentRecords,
  experimentRecordCount,
  experimentReceipts,
} from '../../storage/src/evaluation-records.js';
import { traceMemoryLineage } from './evaluation-trace-lineage.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { EvaluationTrialReceipt } from './evaluation-trials.js';
import type { MemoryCheckpoint } from './evaluation-checkpoint.js';
import {
  EvaluationTraceInputSchema,
  type EvaluationTraceInput,
  type EvaluationTreatment,
} from '../../contracts/src/evaluation-research.js';
import { withEvaluationTaskEvidence, withEvaluationEvidence } from './evaluation-evidence.js';
/** Paged provenance diagnostics. References/exposure never become evidence of semantic support. */
export function evaluationTrace(store: Store, artifacts: ArtifactStore, raw: unknown) {
  const parsed = EvaluationTraceInputSchema.safeParse(raw);
  if (!parsed.success) {
    if (
      parsed.error.issues.some((issue) => issue.path[0] === 'limit' || issue.path[0] === 'offset')
    )
      throw new HoraeError('EVAL_TRACE_RANGE', 'Use bounded trace pages');
    throw new HoraeError('EVAL_TRACE_INPUT', 'Provide a task ID and valid evidence hashes');
  }
  const input = parsed.data;
  if (!store.getRecord('task', input.taskId))
    return withEvaluationTaskEvidence(store, artifacts, input.taskId, (ledger) =>
      traceRecords(ledger, artifacts, input),
    );
  return traceRecords(store, artifacts, input);
}
function traceRecords(store: Store, artifacts: ArtifactStore, input: EvaluationTraceInput) {
  const { limit, offset } = input;
  const matchesSource = (source: RuntimeContextView['sources'][number]) =>
    !input.sourceHash ||
    source.artifactHash === input.sourceHash ||
    source.contentHash === input.sourceHash;
  const views = store
    .recordsForTask<RuntimeContextView>('runtime-context-view', input.taskId)
    .filter((view) => !input.sourceHash || view.sources.some(matchesSource));
  const sources = views.flatMap((view) => view.sources.filter(matchesSource));
  const operations = new Set(views.map((view) => view.operationId));
  const { tasks, versions, memories } = traceMemoryLineage(
    store,
    input.taskId,
    sources.flatMap((source) =>
      source.memoryIdentity
        ? [source.artifactHash, source.memoryIdentity.version]
        : [source.artifactHash],
    ),
  );
  const records = traceCandidateRecords(store, tasks, operations, memories)
    .filter(({ kind, id, value }) => {
      const owners = [value.taskId, value.trial?.taskId, value.consumer?.taskId];
      if (owners.some((owner) => owner !== undefined && !tasks.has(owner))) return false;
      if (!input.sourceHash) return true;
      return (
        (value.operationId !== undefined && operations.has(value.operationId)) ||
        (value.sourceOperationId !== undefined && operations.has(value.sourceOperationId)) ||
        ((kind === 'runtime-context-view' || kind === 'model-execution') && operations.has(id)) ||
        (value.version !== undefined && versions.has(value.version)) ||
        (value.artifactHash !== undefined && versions.has(value.artifactHash)) ||
        (kind === 'evaluation-trial-receipt' &&
          value.operations?.some((op) => operations.has(op.id)))
      );
    })
    .map((r) => ({
      kind: r.kind,
      id: r.id,
      taskId: r.value.taskId ?? r.value.trial?.taskId ?? input.taskId,
      sourceTaskId: r.value.sourceTaskId ?? null,
      sourceMemoryVersion: r.value.sourceMemoryVersion ?? null,
      scopeId: r.value.scopeId ?? r.value.consumer?.scopeId ?? null,
      operationId: r.value.operationId ?? r.value.sourceOperationId ?? null,
      artifactHash:
        r.value.artifactHash ?? r.value.contextArtifactHash ?? r.value.resultArtifactHash ?? null,
      inputVersion: r.value.inputVersion ?? null,
      state: r.value.status ?? r.value.state ?? null,
      ...(r.kind === 'runtime-context-view'
        ? {
            sources: (r.value.sources ?? []).filter(matchesSource).map((s) => ({
              id: s.id,
              kind: s.kind,
              artifactHash: s.artifactHash,
              contentHash: s.contentHash,
              exposure: s.exposure,
              offsetBytes: s.offsetBytes,
              lengthBytes: s.lengthBytes,
              document: s.document ?? null,
            })),
          }
        : {}),
    }));
  const hash = artifacts.put(canonicalJson(records)).hash;
  if (input.expectedHash && input.expectedHash !== hash)
    throw new HoraeError('EVAL_TRACE_CHANGED', 'Restart pagination after the evidence changes');
  const missingHashes = [...new Set(sources.map((source) => source.artifactHash))].filter((h) => {
    try {
      artifacts.read(h);
      return false;
    } catch {
      return true;
    }
  });
  const page = records.slice(offset, offset + limit),
    nextOffset = offset + page.length < records.length ? offset + page.length : null;
  const readings = store
    .recordsForTask<{
      taskId: string;
      artifactHash?: string;
      originalPdfHash?: string | null;
      coverageComplete?: boolean;
      allPagesHaveText?: boolean;
    }>('context-reading', input.taskId)
    .filter(
      (reading) =>
        !input.sourceHash ||
        (reading.artifactHash !== undefined && versions.has(reading.artifactHash)) ||
        reading.originalPdfHash === input.sourceHash,
    );
  return {
    kind: 'evaluation-trace-v1',
    hash,
    offset,
    total: records.length,
    nextOffset,
    records: page,
    complete:
      nextOffset === null &&
      offset === 0 &&
      missingHashes.length === 0 &&
      readings.every((r) => r.coverageComplete && r.allPagesHaveText),
    evidenceCoverage: {
      missingHashes,
      unreadOrIncompleteDocuments: readings.filter(
        (r) => !r.coverageComplete || !r.allPagesHaveText,
      ).length,
      paginationRequired: nextOffset !== null || offset !== 0,
    },
    semanticSupport: 'NOT_ASSESSED',
    billingSource: 'EXISTING_LEDGER',
  };
}
export function interventionReport(store: Store, artifacts: ArtifactStore, experimentId: string) {
  const receipts = experimentReceipts<EvaluationTrialReceipt>(store, experimentId);
  const latest = new Map<string, EvaluationTrialReceipt>();
  for (const r of receipts)
    if (!latest.has(r.trial.id) || latest.get(r.trial.id)!.settledAt < r.settledAt)
      latest.set(r.trial.id, r);
  const outcomes = experimentRecords<{ trialId: string; status: string }>(
    store,
    'evaluation-attempt',
    experimentId,
  );
  const groups = new Map<
    string,
    Array<{
      receipt: EvaluationTrialReceipt;
      treatment: EvaluationTreatment;
      status: string;
      trigger: { memoryExposed: boolean; managedContextPublished: boolean; observed: boolean };
    }>
  >();
  for (const receipt of latest.values()) {
    if (!receipt.trial.checkpointHash || !receipt.trial.treatmentHash) continue;
    const { treatment } = JSON.parse(
      artifacts.read(receipt.trial.treatmentHash).toString('utf8'),
    ) as {
      treatment: EvaluationTreatment;
    };
    const prefix = JSON.parse(
      artifacts.read(receipt.trial.checkpointHash).toString('utf8'),
    ) as MemoryCheckpoint;
    const trigger = withEvaluationEvidence(
      store,
      artifacts,
      receipt.trial.id,
      receipt.trial.taskId,
      (ledger) => {
        const operationIds = new Set(prefix.operationIds);
        const memoryExposed = ledger
          .recordsForTask<RuntimeContextView>('runtime-context-view', prefix.taskId)
          .some(
            (v) =>
              operationIds.has(v.operationId) &&
              v.sources.some(
                (s) =>
                  ['memory', 'project-memory', 'personal-memory'].includes(s.kind) &&
                  s.exposure === 'CONTENT',
              ),
          );
        const managedContextPublished = !!ledger.db
          .prepare(
            `SELECT 1 FROM events WHERE task_id=? AND type='ContextManagementState' AND seq<=?
           AND json_extract(json,'$.state')='PUBLISHED' LIMIT 1`,
          )
          .get(prefix.taskId, prefix.eventCutoff);
        return {
          memoryExposed,
          managedContextPublished,
          observed: memoryExposed || managedContextPublished,
        };
      },
    );
    const groupKey = canonicalJson([
      receipt.trial.checkpointHash,
      receipt.trial.policyHash,
      receipt.trial.architecture,
    ]);
    const group = groups.get(groupKey) ?? [];
    group.push({
      receipt,
      treatment,
      trigger,
      status: outcomes.find((o) => o.trialId === receipt.trial.id)?.status ?? 'PENDING',
    });
    groups.set(groupKey, group);
  }
  const entries = [...groups.values()].flat(),
    planned = experimentRecordCount(store, 'evaluation-slot', experimentId),
    triggered = entries.filter((e) => e.trigger.observed).length;
  const summarize = (rows: typeof entries) =>
    ['ORIGINAL', 'NOOP', 'TREATMENT'].map((arm) => {
      const selected = rows.filter((e) => e.treatment.arm === arm);
      return {
        arm,
        observed: selected.length,
        passed: selected.filter((e) => e.status === 'PASS').length,
        failed: selected.filter((e) => e.status === 'FAIL').length,
        pending: selected.filter((e) => e.status === 'PENDING').length,
      };
    });
  const report = {
    kind: 'intervention-report-v1',
    experimentId,
    groups: [...groups.values()].map((entries) => ({
      checkpointHash: entries[0]!.receipt.trial.checkpointHash,
      policyHash: entries[0]!.receipt.trial.policyHash,
      architecture: entries[0]!.receipt.trial.architecture,
      controlsComplete: ['ORIGINAL', 'NOOP', 'TREATMENT'].every((arm) =>
        entries.some((e) => e.treatment.arm === arm),
      ),
      entries: entries.map((e) => ({
        trialId: e.receipt.trial.id,
        treatment: e.treatment,
        trigger: e.trigger,
        status: e.status,
        prefixCost: e.receipt.prefixCost,
        continuationCost: e.receipt.continuationCost,
        selectedCandidateId: e.receipt.selectedCandidateId,
      })),
    })),
    planned,
    started: experimentRecordCount(store, 'evaluation-trial', experimentId),
    observed: entries.length,
    assignedTreatments: entries.filter((e) => e.treatment.targets.length > 0).length,
    triggered,
    triggerDefinition:
      'Actual memory CONTENT exposure or published managed context before the common checkpoint; assignment alone does not count',
    triggerRateAmongObserved: entries.length ? triggered / entries.length : null,
    triggerRateBoundsAmongPlanned: planned
      ? {
          lower: triggered / planned,
          upper: Math.min(1, (triggered + Math.max(0, planned - entries.length)) / planned),
        }
      : null,
    descriptiveOutcomes: {
      overallObserved: summarize(entries),
      byTrigger: [false, true].map((observed) => ({
        triggered: observed,
        arms: summarize(entries.filter((e) => e.trigger.observed === observed)),
      })),
    },
    inference:
      'Controlled comparisons require complete original/noop/treatment groups and independent outcome grades',
  };
  const hash = artifacts.put(canonicalJson(report)).hash;
  store.putRecord('evaluation-intervention-report', hash, report);
  return { hash, report };
}
