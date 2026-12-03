import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { WorkPlanRecord } from '../../contracts/src/delegation.js';
import type { EvaluationReport } from '../../contracts/src/runtime-learning.js';
import { EvaluationTrialAuthority } from './evaluation-trials.js';
import { MemoryPolicyEvolutionAuthority } from './memory-policy-evolution.js';
import { ProcedureAuthority } from './procedure-state.js';

/** An experimental advice rule over existing obligations; it grants no tools or extra turns. */
export function actionChoices(
  store: Store,
  task: Task,
  scopeId: string | null,
  plan: WorkPlanRecord | null,
  checks: Array<{ id: string; status: string }>,
  rule: string,
  artifacts?: ArtifactStore,
) {
  const contested = plan?.premises.filter((p) => p.status === 'CONTESTED').map((p) => p.id) ?? [];
  const missing = plan?.premises.filter((p) => p.status !== 'SUPPORTED').map((p) => p.id) ?? [];
  const scopes = store.recordsForTask<{
    taskId: string;
    packet: { workId?: string };
    state: string;
  }>('cluster-scope', task.id);
  const independent =
    plan?.works
      .filter(
        (w) =>
          w.dependencies.length === 0 &&
          !scopes.some(
            (s) => s.packet.workId === w.id && !['FAILED', 'CANCELLED'].includes(s.state),
          ),
      )
      .map((w) => w.id) ?? [];
  const canDelegate =
    scopeId === null &&
    store.getRecord<{ architecture: string }>('task-runtime', task.id)?.architecture === 'ULTRA';
  const environment = store.getRecord<{ environmentHash: string; state: string }>(
    'user-execution-grant',
    task.id,
  );
  const procedureVersions = artifacts
    ? new ProcedureAuthority(store, artifacts)
        .catalog(
          task,
          scopeId,
          {
            query:
              store.getRecord<{ goal: string }>('user-root', task.id)?.goal ?? 'Current method',
            purpose: 'METHOD',
            conditions: [
              { name: 'scope', value: scopeId ? 'WORKER' : 'ROOT' },
              {
                name: 'architecture',
                value:
                  store.getRecord<{ architecture: string }>('task-runtime', task.id)
                    ?.architecture ?? 'SINGLE',
              },
            ],
          },
          scopeId
            ? (store.getRecord<{ allowedTools: string[] }>('cluster-scope', scopeId)
                ?.allowedTools ?? [])
            : task.allowedCapabilities,
        )
        .cards.map((c) => c.version)
    : store
        .listRecords<{
          version: string;
          state: string;
          taskId: string;
          scopeId: string | null;
          validation?: { level: string };
          definition: { environmentHash: string; tools: string[] };
        }>('procedure')
        .filter(
          (p) =>
            p.state === 'PUBLISHED' &&
            p.validation?.level === 'INDEPENDENT_CASES_V1' &&
            environment?.state === 'ACTIVE' &&
            p.definition.environmentHash === environment.environmentHash &&
            p.definition.tools.every((t) =>
              task.allowedCapabilities.includes(t as Task['allowedCapabilities'][number]),
            ) &&
            p.taskId === task.id &&
            p.scopeId === scopeId,
        )
        .map((p) => p.version);
  const choices = [
    {
      id: 'continue',
      action: 'CONTINUE',
      expectedObservation: 'Complete the current supported line',
      discriminates: [],
      estimatedCalls: 1,
      applicable: !missing.length,
    },
    {
      id: 'read-original',
      action: 'READ',
      expectedObservation: 'Obtain the missing original input',
      discriminates: missing,
      estimatedCalls: 2,
      applicable: missing.length > 0 && contested.length === 0,
    },
    {
      id: 'discriminate',
      action: 'VERIFY',
      expectedObservation: 'Distinguish the competing premises with an independent check',
      discriminates: contested,
      estimatedCalls: 2,
      applicable: contested.length > 0 || checks.some((c) => c.status !== 'PASS'),
    },
    {
      id: 'independent-gap',
      action: 'DELEGATE',
      expectedObservation: 'Resolve an independent unmet obligation',
      discriminates: independent,
      estimatedCalls: 3,
      applicable: canDelegate && !missing.length && independent.length > 0,
    },
    {
      id: 'procedure',
      action: 'APPLY_PROCEDURE',
      expectedObservation:
        'Read and check conditions of a published method before applying it to current inputs',
      discriminates: missing,
      estimatedCalls: 2,
      applicable: procedureVersions.length > 0,
    },
  ];
  const recommendation = contested.length
    ? 'discriminate'
    : missing.length
      ? 'read-original'
      : checks.some((c) => c.status !== 'PASS')
        ? 'discriminate'
        : canDelegate && independent.length
          ? 'independent-gap'
          : 'continue';
  return {
    rule,
    choices,
    procedureVersions,
    recommended: rule === 'DISCRIMINATION_RULES' ? recommendation : null,
    competingPremises: contested,
    unresolvedObligations: missing,
    attribution: 'Observation novelty, decision change and final outcome are measured separately',
  };
}
/** Consume frozen independent outcomes. Negative and inconclusive results remain useful records. */
export function assessResearchCandidate(
  store: Store,
  artifacts: ArtifactStore,
  input: {
    reportHash: string;
    hypothesis: string;
    procedureVersion?: string;
    trainingGroupIds: string[];
    sourceTaskIds: string[];
  },
) {
  const report = store.getRecord<EvaluationReport>('evaluation-report', input.reportHash);
  if (
    !report ||
    canonicalJson(report) !== artifacts.read(input.reportHash).toString('utf8') ||
    report.version !== 3 ||
    !report.runBound
  )
    throw new HoraeError(
      'RESEARCH_REAL_CONFIRMATION_REQUIRED',
      'Use a v3 report bound to independently graded runs',
    );
  const pack = JSON.parse(
    artifacts.read(report.packHash).toString('utf8'),
  ) as import('../../contracts/src/runtime-learning.js').EvaluationPack;
  const confirmation = pack.cases.filter((c) => c.split === 'CONFIRMATION');
  if (confirmation.some((c) => input.trainingGroupIds.includes(c.independentGroupId!)))
    throw new HoraeError(
      'RESEARCH_HELDOUT_LEAKAGE',
      'Training source groups cannot become transfer confirmation groups',
    );
  const trials = new EvaluationTrialAuthority(store, artifacts),
    receipts = report.outcomes.map((o) => trials.receipt(o.receiptHash));
  if (receipts.some((r) => input.sourceTaskIds.includes(r.trial.taskId)))
    throw new HoraeError('RESEARCH_HELDOUT_LEAKAGE', 'Use unseen tasks for confirmation');
  let procedureValidated = true;
  let transferApplications = 0;
  if (input.procedureVersion) {
    const p = store.getRecord<{ state: string; validation?: { level: string } }>(
      'procedure',
      input.procedureVersion,
    );
    procedureValidated = p?.state === 'PUBLISHED' && p.validation?.level === 'INDEPENDENT_CASES_V1';
    const receiptRequests = new Set(
      receipts
        .filter((r) => r.trial.policyHash === report.candidateHash)
        .flatMap((r) => r.toolReceipts.map((t) => t.id)),
    );
    transferApplications = store
      .listRecords<{ requestId: string; version: string }>('procedure-application')
      .filter(
        (a) => a.version === input.procedureVersion && receiptRequests.has(a.requestId),
      ).length;
  }
  const fullCalls = (p: string) =>
    report.outcomes
      .filter((o) => o.policyHash === p)
      .reduce((n, o) => n + o.cost.modelCalls + o.cost.verificationCalls, 0);
  const generation = new MemoryPolicyEvolutionAuthority(store, artifacts).searchCost(
    [report.candidateHash],
    input.sourceTaskIds,
    true,
  );
  const constructionCalls =
    generation.modelCalls +
    generation.verificationCalls +
    input.sourceTaskIds.reduce(
      (n, id) =>
        n +
        store
          .recordsForTask<{ taskId: string; capability: string }>('operation', id)
          .filter((o) => o.capability === 'model.generate').length +
        store.recordsForTask<{ taskId: string }>('execution-job', id).length,
      0,
    );
  const saving = fullCalls(report.baselineHash) - fullCalls(report.candidateHash);
  const pending = report.outcomes.some(
    (o) =>
      o.status === 'PENDING' ||
      o.accountingStatus === 'PENDING' ||
      o.gradingStatus === 'INCONCLUSIVE',
  );
  const decision = pending
    ? 'INCONCLUSIVE_PENDING_EVIDENCE'
    : !procedureValidated
      ? 'REJECT_UNVALIDATED_PROCEDURE'
      : input.procedureVersion && !transferApplications
        ? 'REJECT_TRANSFER_NOT_EXECUTED'
        : report.criticalRegressions.length || report.meanQualityDifference < 0
          ? 'REJECT_REGRESSION'
          : report.eligibleForDefault
            ? 'CONFIRMED_IN_RECORDED_CONDITIONS'
            : saving <= 0 && report.meanQualityDifference <= 0
              ? 'RETAIN_CURRENT_RULES_NO_NET_GAIN'
              : 'INCONCLUSIVE_RETAIN_CURRENT_RULES';
  const record = {
    kind: 'research-candidate-assessment-v1',
    ...input,
    evidencePhase: report.confirmationDesign?.phase ?? 'UNKNOWN',
    decision,
    constructionCalls,
    continuationCallSaving: saving,
    amortizationTasks:
      saving > 0
        ? Math.ceil(constructionCalls / (saving / Math.max(1, confirmation.length)))
        : null,
    moneyComparable: receipts.every(
      (r) => r.money?.amountMicroUsd !== null && r.money?.amountMicroUsd !== undefined,
    ),
    conditions: {
      consumers: receipts.flatMap((r) =>
        r.models.map((m) => ({
          architecture: r.trial.architecture,
          role: m.roleFacts?.role ?? 'UNKNOWN',
          modelKey: m.roleFacts?.modelKey ?? null,
          toolsHash: m.roleFacts?.toolsHash ?? null,
          surfaceHash: m.roleFacts?.surfaceHash ?? null,
        })),
      ),
      architectures: report.architectures,
      resources: confirmation.map((c) => c.resourcesHash ?? pack.resourcesHash),
      independentGroups: confirmation.map((c) => c.independentGroupId),
    },
    promotion: 'EXISTING_V3_DEFAULT_AUTHORITY_ONLY',
  };
  const hash = artifacts.put(canonicalJson(record)).hash;
  store.putRecord('evaluation-research-assessment', hash, record);
  return { hash, record };
}
