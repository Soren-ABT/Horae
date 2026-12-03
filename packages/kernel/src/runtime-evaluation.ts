import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  EvaluationPackSchema,
  EvaluationCostSchema,
  type EvaluationPack,
  type EvaluationOutcome,
  type EvaluationReport,
  type EvaluationCost,
} from '../../contracts/src/runtime-learning.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { experimentRecords } from '../../storage/src/evaluation-records.js';
import { openStore, ArtifactStore as TrialArtifacts } from '../../storage/src/index.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import {
  EvaluationTrialAuthority,
  EvaluationGraderSchema,
  type EvaluationTrial,
} from './evaluation-trials.js';
import { familyInterval } from './evaluation-statistics.js';
import { semanticGrader, validateGraderArtifacts } from './evaluation-grading.js';
import { evaluationBuild, protocolVerified } from './evaluation-protocol.js';
import {
  captureEvaluationEvidence,
  copyEvidence,
  withEvaluationEvidence,
} from './evaluation-evidence.js';
import type { EvaluationTerminal } from './evaluation-trials.js';
import { MemoryPolicyEvolutionAuthority } from './memory-policy-evolution.js';
import { evaluationPrefixCost } from './evaluation-prefix-cost.js';
import { exactJsonProductMatches } from './evaluation-answer.js';

const zero = (): EvaluationCost => ({
  modelCalls: 0,
  verificationCalls: 0,
  elapsedMs: 0,
  repeatedWork: 0,
  costMicroUsd: 0,
});
function sum(costs: EvaluationCost[]): EvaluationCost {
  const total = zero();
  for (const cost of costs)
    for (const key of Object.keys(total) as Array<keyof EvaluationCost>) total[key] += cost[key];
  return total;
}
export interface EvaluationSlot {
  id: string;
  experimentId: string;
  caseId: string;
  policyHash: string;
  repetition: number;
  hash: string;
  state: 'PLANNED' | 'BOUND' | 'TERMINAL' | 'NOT_STARTED' | 'EXCLUDED';
  trialId: string | null;
  failureHash?: string;
  reason?: string;
  allocationHash?: string;
}
export interface EvaluationAllocation {
  slotId: string;
  experimentId: string;
  packHash: string;
  caseId: string;
  policyHash: string;
  calls: number;
}
interface Experiment {
  id: string;
  packHash: string;
  baselineHash: string;
  candidateHashes: string[];
  selectedHash: string | null;
  protocolHash: string;
  phase: 'DEVELOPMENT' | 'CONFIRMATION' | 'COMPLETE';
  maxCalls: number;
  deadline: number;
}
const AttemptSchema = z.strictObject({
  attemptId: z.string().min(1).max(160),
  caseId: z.string().min(1).max(160),
  policyHash: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: z.enum(['COMPLETED', 'INTERRUPTED', 'HARNESS_ERROR', 'PENDING']),
  outputHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  receiptHash: z.string().regex(/^[a-f0-9]{64}$/),
  cost: EvaluationCostSchema,
});
/** Offline developer surface, deliberately absent from the model tool catalog. */
export class RuntimeEvaluationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private get(id: string) {
    const e = this.store.getRecord<Experiment>('runtime-experiment', id);
    if (!e) throw new HoraeError('EXPERIMENT_NOT_FOUND', 'Start a frozen experiment first');
    return e;
  }
  pack(raw: unknown) {
    const pack = EvaluationPackSchema.parse(raw);
    if (
      !pack.cases.some((c) => c.split === 'DEVELOPMENT') ||
      !pack.cases.some((c) => c.split === 'CONFIRMATION')
    )
      throw new HoraeError('EVAL_SPLIT_REQUIRED', 'Both independent splits are required');
    this.artifacts.read(pack.resourcesHash);
    if (pack.harnessComparison) {
      this.artifacts.read(pack.harnessComparison.hypothesisHash);
      for (const arm of pack.harnessComparison.armBindings) {
        const policy = new HarnessPolicyAuthority(this.store, this.artifacts).get(arm.policyHash);
        if (!policy.manifest.architectures.includes(arm.architecture))
          throw new HoraeError(
            'EVAL_ARM_ARCHITECTURE',
            'Each recipe must support its frozen architecture',
          );
        this.artifacts.read(arm.resourcesHash);
      }
      const trials = new EvaluationTrialAuthority(this.store, this.artifacts);
      const pilot = pack.harnessComparison.pilotReceiptHashes.map((h) => trials.receipt(h));
      if (new Set(pilot.map((p) => p.trial.taskId)).size !== pilot.length)
        throw new HoraeError(
          'EVAL_PILOT_REPLAY',
          'One task cannot create independent pilot samples',
        );
      if (
        pack.harnessComparison.phase === 'CONFIRMATION' &&
        pilot.some(
          (p) =>
            !this.store
              .listRecords<EvaluationOutcome>('evaluation-attempt')
              .some((o) => o.receiptHash === p.receiptHash),
        )
      )
        throw new HoraeError(
          'EVAL_PILOT_UNGRADED',
          'Grade actual pilot trials before freezing confirmation',
        );
    }
    if (pack.delegation) {
      for (const arm of pack.delegation.armBindings) {
        const policy = new HarnessPolicyAuthority(this.store, this.artifacts).get(arm.policyHash);
        if (!policy.manifest.architectures.includes(arm.architecture))
          throw new HoraeError(
            'EVAL_ARM_ARCHITECTURE',
            'Each recipe must support its frozen architecture',
          );
        this.artifacts.read(arm.resourcesHash);
      }
      const trials = new EvaluationTrialAuthority(this.store, this.artifacts);
      const pilot = pack.delegation.pilotReceiptHashes.map((h) => trials.receipt(h));
      if (new Set(pilot.map((p) => p.trial.taskId)).size !== pilot.length)
        throw new HoraeError(
          'EVAL_PILOT_REPLAY',
          'Repeated receipts from one task do not create independent pilot trials',
        );
      for (const h of pack.delegation.previousCampaignRefs) this.artifacts.read(h);
      const observed = this.store
        .listRecords<EvaluationOutcome>('evaluation-attempt')
        .filter((o) => pilot.some((p) => p.trial.id === o.trialId));
      if (pack.delegation.phase === 'CONFIRMATION' && observed.length < pilot.length)
        throw new HoraeError(
          'EVAL_PILOT_UNGRADED',
          'Grade pilot trials before freezing the confirmation pack',
        );
    }
    for (const c of pack.cases) {
      if (c.armResources)
        for (const hash of Object.values(c.armResources)) this.artifacts.read(hash);
      if (
        c.comparisonPredictionHash &&
        !this.store
          .listRecords<{ artifactHash: string }>('memory-comparison-prediction')
          .some((p) => p.artifactHash === c.comparisonPredictionHash)
      )
        throw new HoraeError(
          'EVAL_PREDICTION_REQUIRED',
          'Freeze a registered comparison prediction before binding confirmation trials',
        );
      this.artifacts.read(c.promptHash);
      JSON.parse(this.artifacts.read(c.expectedHash).toString('utf8'));
      if (c.resourcesHash) this.artifacts.read(c.resourcesHash);
      if (c.initialStateHash) this.artifacts.read(c.initialStateHash);
      if (
        c.checkpointHash &&
        !this.store.getRecord('memory-evaluation-checkpoint', c.checkpointHash)
      )
        throw new HoraeError(
          'EVAL_CHECKPOINT_REQUIRED',
          'Freeze an actual checkpoint before constructing intervention cases',
        );
      if (c.graderSpecHash) {
        const grader = EvaluationGraderSchema.parse(
          JSON.parse(this.artifacts.read(c.graderSpecHash).toString('utf8')),
        );
        validateGraderArtifacts(this.artifacts, grader);
        if (pack.version === 3 && pack.purpose === 'MODEL_QUALITY' && !semanticGrader(grader))
          throw new HoraeError(
            'EVAL_SEMANTIC_GRADER_REQUIRED',
            'Exposure or exit-code checks alone cannot confirm task quality',
          );
      }
    }
    return this.artifacts.put(canonicalJson(pack)).hash;
  }
  start(input: {
    id: string;
    packHash: string;
    baselineHash: string;
    candidateHashes: string[];
    protocolHash: string;
    maxCalls: number;
    deadline: number;
  }) {
    const existing = this.store.getRecord<Experiment>('runtime-experiment', input.id);
    if (existing) {
      const { selectedHash: _, phase: __, ...frozen } = existing;
      if (canonicalJson(frozen) !== canonicalJson(input))
        throw new HoraeError('EXPERIMENT_ID_CONFLICT', 'Frozen inputs changed');
      return existing;
    }
    const pack = EvaluationPackSchema.parse(
      JSON.parse(this.artifacts.read(input.packHash).toString('utf8')),
    );
    if (
      pack.harnessComparison &&
      canonicalJson(
        [...new Set(pack.harnessComparison.armBindings.map((a) => a.policyHash))].sort(),
      ) !== canonicalJson([input.baselineHash, ...input.candidateHashes].sort())
    )
      throw new HoraeError('EVAL_ARMS_REQUIRED', 'Run exactly the preregistered harness recipes');
    if (
      pack.delegation &&
      canonicalJson(pack.delegation.armBindings.map((a) => a.policyHash).sort()) !==
        canonicalJson([input.baselineHash, ...input.candidateHashes].sort())
    )
      throw new HoraeError('EVAL_ARMS_REQUIRED', 'Run exactly the five frozen delegation recipes');
    if (
      pack.baselineRecipes &&
      canonicalJson(pack.baselineRecipes.map((a) => a.policyHash).sort()) !==
        canonicalJson([input.baselineHash, ...input.candidateHashes].sort())
    )
      throw new HoraeError('EVAL_ARMS_REQUIRED', 'Run all five frozen baseline recipes');
    if (
      !input.candidateHashes.length ||
      new Set(input.candidateHashes).size !== input.candidateHashes.length ||
      input.candidateHashes.includes(input.baselineHash) ||
      !Number.isSafeInteger(input.maxCalls) ||
      input.maxCalls < 0 ||
      input.deadline <= Date.now()
    )
      throw new HoraeError(
        'EXPERIMENT_INPUT_INVALID',
        'Freeze distinct candidates, a budget and a future deadline',
      );
    const policies = new HarnessPolicyAuthority(this.store, this.artifacts);
    for (const hash of [input.baselineHash, ...input.candidateHashes]) policies.get(hash);
    this.artifacts.read(input.protocolHash);
    const experiment: Experiment = { ...input, selectedHash: null, phase: 'DEVELOPMENT' };
    this.store.putRecord('runtime-experiment', input.id, experiment);
    if (pack.version === 3) {
      this.artifacts.read(pack.confirmationDesign!.buildHash);
      for (const c of pack.cases)
        for (const policyHash of [input.baselineHash, ...input.candidateHashes])
          for (
            let repetition = 0;
            repetition < pack.confirmationDesign!.repetitions;
            repetition++
          ) {
            const identity = { experimentId: input.id, caseId: c.id, policyHash, repetition };
            const hash = this.artifacts.put(canonicalJson(identity)).hash,
              id = 'slot-' + hash;
            this.store.putRecord('evaluation-slot', id, {
              ...identity,
              id,
              hash,
              state: 'PLANNED',
              trialId: null,
            } satisfies EvaluationSlot);
          }
    }
    return experiment;
  }
  cases(id: string): Array<Omit<EvaluationPack['cases'][number], 'expectedHash'>> {
    const e = this.get(id),
      pack = this.readPack(e);
    // Callers run tasks from prompt originals; gold never enters model requests.
    return pack.cases.filter((c) => c.split === e.phase).map(({ expectedHash: _, ...c }) => c);
  }
  private readPack(e: Experiment) {
    return EvaluationPackSchema.parse(JSON.parse(this.artifacts.read(e.packHash).toString('utf8')));
  }
  slots(id: string) {
    return experimentRecords<EvaluationSlot>(this.store, 'evaluation-slot', id);
  }
  outcomes(id: string): EvaluationOutcome[] {
    const actual = experimentRecords<EvaluationOutcome & { experimentId: string }>(
      this.store,
      'evaluation-attempt',
      id,
    );
    const slots = this.slots(id);
    const attemptedSlots = new Set(actual.map((attempt) => attempt.slotId));
    return [
      ...actual,
      ...slots
        .filter((s) => s.state !== 'EXCLUDED' && !attemptedSlots.has(s.id))
        .map((s) => ({
          slotId: s.id,
          attemptId: s.id,
          caseId: s.caseId,
          policyHash: s.policyHash,
          status: s.state === 'NOT_STARTED' ? ('HARNESS_ERROR' as const) : ('PENDING' as const),
          outputHash: null,
          receiptHash: s.failureHash ?? s.hash,
          cost: zero(),
          terminalReason: s.reason ?? 'NOT_STARTED',
          accountingStatus:
            s.state === 'NOT_STARTED' ? ('COMPLETE' as const) : ('PENDING' as const),
        })),
    ];
  }
  failSlot(id: string, slotId: string, reason: string) {
    const e = this.get(id),
      slot = this.slots(id).find((s) => s.id === slotId);
    const c = this.readPack(e).cases.find((c) => c.id === slot?.caseId);
    if (!slot || slot.trialId || c?.split !== e.phase || !reason.trim())
      throw new HoraeError(
        'EVAL_SLOT_FAILURE',
        'Only an unstarted slot in the current phase can record a preparation failure',
      );
    if (slot.state === 'NOT_STARTED') return slot;
    const failureHash = this.artifacts.put(
      canonicalJson({
        kind: 'evaluation-start-failure-v1',
        slotId,
        reason: reason.slice(0, 512),
        at: Date.now(),
      }),
    ).hash;
    const next = {
      ...slot,
      state: 'NOT_STARTED' as const,
      reason: reason.slice(0, 512),
      failureHash,
    };
    this.store.putRecord('evaluation-slot', slotId, next);
    return next;
  }
  reserveTrial(id: string, slotId: string) {
    const e = this.get(id),
      pack = this.readPack(e),
      slot = this.slots(id).find((s) => s.id === slotId);
    if (
      !slot ||
      slot.state !== 'PLANNED' ||
      pack.cases.find((c) => c.id === slot.caseId)?.split !== e.phase
    )
      throw new HoraeError('EVAL_SLOT_REQUIRED', 'Reserve a planned trial in the current phase');
    if (slot.allocationHash)
      return {
        hash: slot.allocationHash,
        allocation: JSON.parse(
          this.artifacts.read(slot.allocationHash).toString('utf8'),
        ) as EvaluationAllocation,
      };
    if (
      this.slots(id).some(
        (s) => s.allocationHash && !['TERMINAL', 'NOT_STARTED', 'EXCLUDED'].includes(s.state),
      )
    )
      throw new HoraeError(
        'EVAL_ALLOCATION_PENDING',
        'Collect the previous isolated trial before reserving another',
      );
    const search = new MemoryPolicyEvolutionAuthority(this.store, this.artifacts).searchCost(
      e.candidateHashes,
      experimentRecords<EvaluationTrial>(this.store, 'evaluation-trial', id).map((t) => t.taskId),
      true,
    );
    const used = sum([
      ...this.outcomes(id).map((o) => o.cost),
      search,
      evaluationPrefixCost(this.store, id),
    ]);
    const calls = Math.min(
      pack.limits.calls,
      e.maxCalls - used.modelCalls - used.verificationCalls,
    );
    if (calls < 1 || Date.now() >= e.deadline)
      throw new HoraeError('EVAL_BUDGET_EXHAUSTED', 'No unreserved experiment budget remains');
    const allocation: EvaluationAllocation = {
      slotId,
      experimentId: id,
      packHash: e.packHash,
      caseId: slot.caseId,
      policyHash: slot.policyHash,
      calls,
    };
    const hash = this.artifacts.put(canonicalJson(allocation)).hash;
    this.store.putRecord('evaluation-slot', slotId, { ...slot, allocationHash: hash });
    return { hash, allocation };
  }
  canIssue(id: string, calls: number, now = Date.now()) {
    const e = this.get(id),
      costs = sum(this.outcomes(id).map((o) => o.cost));
    return (
      e.phase !== 'COMPLETE' &&
      now < e.deadline &&
      costs.modelCalls + costs.verificationCalls + calls <= e.maxCalls
    );
  }
  bindTrial(id: string, input: Parameters<EvaluationTrialAuthority['bind']>[0]) {
    const e = this.get(id),
      pack = this.readPack(e),
      c = pack.cases.find((c) => c.id === input.caseId);
    const prior = this.store.getRecord<EvaluationTrial>('evaluation-trial', input.id);
    if (prior) return new EvaluationTrialAuthority(this.store, this.artifacts).bind(input, pack);
    if (
      input.experimentId !== id ||
      !c ||
      c.split !== e.phase ||
      !(
        e.phase === 'CONFIRMATION' && !pack.delegation && !pack.baselineRecipes
          ? [e.baselineHash, e.selectedHash]
          : [e.baselineHash, ...e.candidateHashes]
      ).includes(input.policyHash) ||
      !this.canIssue(id, 1)
    )
      throw new HoraeError('EVAL_PHASE_MISMATCH', 'Trial is outside the frozen phase or budget');
    const previous = experimentRecords<EvaluationTrial>(this.store, 'evaluation-trial', id).filter(
      (t) => t.caseId === c.id && t.policyHash === input.policyHash,
    );
    if (
      !previous.some((t) => t.id === input.id) &&
      previous.length >= (pack.confirmationDesign?.repetitions ?? pack.statistics?.repetitions ?? 1)
    )
      throw new HoraeError('EVAL_REPETITIONS_FROZEN', 'Repetitions were fixed before confirmation');
    if (pack.version === 3) {
      const slot = this.slots(id).find(
        (s) =>
          (input.slotId ? s.id === input.slotId : s.state === 'PLANNED') &&
          s.caseId === input.caseId &&
          s.policyHash === input.policyHash,
      );
      if (!slot || slot.state !== 'PLANNED')
        throw new HoraeError('EVAL_SLOT_REQUIRED', 'Bind one declared unstarted trial slot');
      const allocationHash = input.allocationHash ?? slot.allocationHash;
      let callLimit = pack.limits.calls;
      if (allocationHash) {
        const allocation = JSON.parse(
          this.artifacts.read(allocationHash).toString('utf8'),
        ) as EvaluationAllocation;
        if (
          allocation.slotId !== slot.id ||
          allocation.experimentId !== id ||
          allocation.packHash !== e.packHash ||
          allocation.caseId !== slot.caseId ||
          allocation.policyHash !== slot.policyHash ||
          !Number.isSafeInteger(allocation.calls) ||
          allocation.calls < 1 ||
          allocation.calls > pack.limits.calls
        )
          throw new HoraeError(
            'EVAL_ALLOCATION_MISMATCH',
            'Use the collector allocation for this exact slot',
          );
        callLimit = allocation.calls;
      }
      if (evaluationBuild(this.artifacts) !== pack.confirmationDesign!.buildHash)
        throw new HoraeError(
          'EVAL_BUILD_CHANGED',
          'The executing runtime differs from the frozen build',
        );
      const trial = new EvaluationTrialAuthority(this.store, this.artifacts).bind(
        { ...input, slotId: slot.id, callLimit, ...(allocationHash ? { allocationHash } : {}) },
        pack,
      );
      this.store.putRecord('evaluation-slot', slot.id, {
        ...slot,
        state: 'BOUND',
        trialId: trial.id,
        ...(allocationHash ? { allocationHash } : {}),
      });
      return trial;
    }
    return new EvaluationTrialAuthority(this.store, this.artifacts).bind(input, pack);
  }
  settleTrial(id: string, trialId: string) {
    const receipt = new EvaluationTrialAuthority(this.store, this.artifacts).settle(trialId);
    if (receipt.trial.experimentId !== id)
      throw new HoraeError('EVAL_TRIAL_CONFLICT', 'Trial belongs to another experiment');
    const terminal = this.store.getRecord<EvaluationTerminal>('evaluation-trial-closed', trialId);
    return this.record(id, {
      attemptId: trialId,
      caseId: receipt.trial.caseId,
      policyHash: receipt.trial.policyHash,
      outcome:
        receipt.accountingStatus === 'PENDING'
          ? 'PENDING'
          : terminal
            ? terminal.delivery
              ? 'COMPLETED'
              : /HARNESS|HOST_STALLED|ERROR|FAILED/.test(terminal.reason)
                ? 'HARNESS_ERROR'
                : 'INTERRUPTED'
            : receipt.outputHash
              ? 'COMPLETED'
              : 'INTERRUPTED',
      outputHash: receipt.outputHash,
      receiptHash: receipt.receiptHash,
      cost: receipt.cost,
    });
  }
  importTrial(id: string, backupDirectory: string, trialId: string) {
    if (resolve(backupDirectory) === resolve(this.store.dataDir))
      throw new HoraeError(
        'EVAL_ISOLATED_BACKUP_REQUIRED',
        'Collect from a separate completed trial backup',
      );
    JSON.parse(readFileSync(join(backupDirectory, 'backup-manifest.json'), 'utf8'));
    const source = openStore(backupDirectory),
      artifacts = new TrialArtifacts(backupDirectory);
    try {
      const receipt = new EvaluationTrialAuthority(source, artifacts).settle(trialId),
        experiment = this.get(id),
        c = this.readPack(experiment).cases.find((c) => c.id === receipt.trial.caseId);
      if (!c || receipt.trial.experimentId !== id)
        throw new HoraeError(
          'EVAL_TRIAL_CONFLICT',
          'The backup belongs to another experiment or case',
        );
      const original = source.getRecord<Experiment>('runtime-experiment', id);
      if (
        original?.packHash !== experiment.packHash ||
        original.protocolHash !== experiment.protocolHash
      )
        throw new HoraeError(
          'EVAL_TRIAL_CONFLICT',
          'The trial used different frozen experiment inputs',
        );
      withEvaluationEvidence(source, artifacts, trialId, receipt.trial.taskId, (ledger) => {
        for (const operation of receipt.operations) {
          const stored = ledger.getRecord<import('../../contracts/src/index.js').Operation>(
            'operation',
            operation.id,
          );
          if (
            !stored ||
            stored.taskId !== receipt.trial.taskId ||
            stored.status !== operation.status ||
            stored.actualCost !== operation.actualCost
          )
            throw new HoraeError(
              'EVAL_SETTLEMENT_REQUIRED',
              'Backup ledger does not match the settled receipt',
            );
        }
      });
      for (const model of receipt.models) {
        artifacts.read(model.requestHash);
        if (model.streamHash) artifacts.read(model.streamHash);
      }
      const graded = new EvaluationTrialAuthority(source, artifacts).gradeResult(
        receipt.receiptHash,
        c,
        true,
      );
      const passed = graded.status === 'PASS';
      const portable =
        source.getRecord<{ hash: string }>('evaluation-trial-evidence', trialId) ??
        captureEvaluationEvidence(source, artifacts, [receipt.trial.taskId]);
      if (receipt.trial.slotId) {
        const slot = this.slots(id).find((s) => s.id === receipt.trial.slotId);
        if (
          !slot ||
          slot.caseId !== receipt.trial.caseId ||
          slot.policyHash !== receipt.trial.policyHash ||
          (slot.allocationHash && slot.allocationHash !== receipt.trial.allocationHash)
        )
          throw new HoraeError(
            'EVAL_ALLOCATION_MISMATCH',
            'The collected trial differs from its reserved slot',
          );
      }
      const previous = this.store.getRecord<EvaluationTrial>('evaluation-trial', trialId);
      const previousSettlement = this.store.getRecord<{ receiptHash: string }>(
        'evaluation-trial-settled',
        trialId,
      );
      if (
        (previous && canonicalJson(previous) !== canonicalJson(receipt.trial)) ||
        (previousSettlement && previousSettlement.receiptHash !== receipt.receiptHash)
      )
        throw new HoraeError(
          'EVAL_TRIAL_CONFLICT',
          'An imported trial cannot replace an existing run or settlement',
        );
      copyEvidence(artifacts, this.artifacts, [portable.hash, receipt.receiptHash, graded.hash]);
      const { receiptHash, ...body } = receipt;
      return this.store.transaction(() => {
        this.store.putRecord('evaluation-trial-receipt', receiptHash, body);
        this.store.putRecord('evaluation-trial', trialId, receipt.trial);
        this.store.putRecord(
          receipt.accountingStatus === 'PENDING'
            ? 'evaluation-trial-progress'
            : 'evaluation-trial-settled',
          trialId,
          { receiptHash },
        );
        this.store.putRecord('evaluation-trial-evidence', trialId, { hash: portable.hash });
        for (const kind of ['evaluation-trial-terminal', 'evaluation-trial-closed']) {
          const terminal = source.getRecord(kind, trialId);
          if (terminal) this.store.putRecord(kind, trialId, terminal);
        }
        const { hash: gradeHash, ...grade } = graded;
        this.store.putRecord('evaluation-grade', gradeHash, grade);
        this.store.putRecord('evaluation-grade-index', receiptHash + ':' + grade.caseHash, {
          hash: gradeHash,
        });
        const caseHash = this.artifacts.put(canonicalJson(c)).hash;
        this.store.putRecord('evaluation-import-grade', `${receiptHash}:${caseHash}`, {
          passed,
          caseHash,
          receiptHash,
          checkpointHash: receipt.trial.checkpointHash,
          sourceDirectory: resolve(backupDirectory),
        });
        return this.settleTrial(id, trialId);
      });
    } finally {
      source.close();
    }
  }
  record(id: string, raw: unknown): EvaluationOutcome {
    const input = AttemptSchema.parse(raw),
      e = this.get(id),
      pack = this.readPack(e);
    const key = `${id}:${input.attemptId}`;
    const old = this.store.getRecord<EvaluationOutcome & { inputHash: string }>(
      'evaluation-attempt',
      key,
    );
    const inputHash = this.artifacts.put(canonicalJson(input)).hash;
    if (old && old.status !== 'PENDING') {
      if (old.inputHash !== inputHash)
        throw new HoraeError('EVAL_ATTEMPT_CONFLICT', 'An attempt cannot be replaced');
      return old;
    }
    const c = pack.cases.find((c) => c.id === input.caseId);
    if (
      !c ||
      c.split !== e.phase ||
      !(
        e.phase === 'CONFIRMATION' && !pack.delegation && !pack.baselineRecipes
          ? [e.baselineHash, e.selectedHash]
          : [e.baselineHash, ...e.candidateHashes]
      ).includes(input.policyHash)
    )
      throw new HoraeError(
        'EVAL_PHASE_MISMATCH',
        'This task and policy are not in the frozen phase',
      );
    this.artifacts.read(input.receiptHash);
    const trial =
      pack.purpose === 'MODEL_QUALITY' ||
      this.store.getRecord('evaluation-trial-receipt', input.receiptHash)
        ? new EvaluationTrialAuthority(this.store, this.artifacts).receipt(input.receiptHash)
        : null;
    if (
      trial &&
      (trial.trial.id !== input.attemptId ||
        trial.trial.experimentId !== id ||
        trial.trial.caseId !== input.caseId ||
        trial.trial.policyHash !== input.policyHash ||
        trial.outputHash !== input.outputHash ||
        canonicalJson(trial.cost) !== canonicalJson(input.cost))
    )
      throw new HoraeError(
        'EVAL_RUN_BINDING',
        'Submitted output or costs differ from the real trial ledger',
      );
    const grader = new EvaluationTrialAuthority(this.store, this.artifacts);
    const grade = trial && pack.version === 3 ? grader.gradeResult(input.receiptHash, c) : null;
    let status: EvaluationOutcome['status'] =
      input.outcome === 'COMPLETED' ? 'FAIL' : input.outcome;
    if (input.outputHash && input.outcome === 'COMPLETED') {
      const passed = grade
        ? grade.status === 'PASS'
        : trial
          ? grader.grade(input.receiptHash, c)
          : exactJsonProductMatches(this.artifacts, input.outputHash, c.expectedHash);
      if (
        passed &&
        input.cost.modelCalls + input.cost.verificationCalls <= pack.limits.calls &&
        input.cost.elapsedMs <= pack.limits.elapsedMs &&
        (!pack.delegation ||
          (input.cost.modelCalls <= pack.delegation.perTaskCallBudget &&
            input.cost.elapsedMs <= pack.delegation.perTaskElapsedMs))
      )
        status = 'PASS';
    }
    if (grade?.status === 'HARNESS_ERROR' && input.outcome === 'COMPLETED')
      status = 'HARNESS_ERROR';
    if (grade?.status === 'INCONCLUSIVE' && input.outcome === 'COMPLETED') status = 'PENDING';
    const outcome: EvaluationOutcome = {
      ...(trial?.trial.slotId ? { slotId: trial.trial.slotId } : {}),
      ...(grade ? { gradeHash: grade.hash, gradingStatus: grade.status } : {}),
      ...(trial?.accountingStatus ? { accountingStatus: trial.accountingStatus } : {}),
      ...(trial?.terminalReason ? { terminalReason: trial.terminalReason } : {}),
      ...(trial ? { trialId: trial.trial.id } : {}),
      attemptId: input.attemptId,
      caseId: input.caseId,
      policyHash: input.policyHash,
      outputHash: input.outputHash,
      receiptHash: input.receiptHash,
      cost: input.cost,
      status,
    };
    this.store.putRecord('evaluation-attempt', key, { ...outcome, experimentId: id, inputHash });
    if (outcome.slotId) {
      const slot = this.store.getRecord<EvaluationSlot>('evaluation-slot', outcome.slotId)!;
      this.store.putRecord('evaluation-slot', slot.id, {
        ...slot,
        trialId: trial!.trial.id,
        state: status === 'PENDING' ? 'BOUND' : 'TERMINAL',
      });
    }
    this.store.appendEvent({
      taskId: null,
      type: 'EvaluationAttemptRecorded',
      payload: {
        experimentId: id,
        attemptId: input.attemptId,
        caseId: c.id,
        status,
        policyHash: input.policyHash,
      },
    });
    return outcome;
  }
  select(id: string, candidateHash: string) {
    const e = this.get(id);
    if (e.phase !== 'DEVELOPMENT' || !e.candidateHashes.includes(candidateHash))
      throw new HoraeError(
        'EVAL_SELECTION_FROZEN',
        'Candidate selection is already frozen or unknown',
      );
    const outcomes = this.outcomes(id),
      pack = this.readPack(e),
      dev = pack.cases.filter((c) => c.split === 'DEVELOPMENT');
    if (
      dev.some((c) =>
        (pack.delegation || pack.version === 3
          ? [e.baselineHash, ...e.candidateHashes]
          : [e.baselineHash, candidateHash]
        ).some(
          (p) =>
            outcomes.filter(
              (o) => o.caseId === c.id && o.policyHash === p && o.status !== 'PENDING',
            ).length < (pack.confirmationDesign?.repetitions ?? pack.statistics?.repetitions ?? 1),
        ),
      )
    )
      throw new HoraeError(
        'EVAL_DEVELOPMENT_INCOMPLETE',
        'Run the baseline and selected candidate on all development cases',
      );
    const next = { ...e, selectedHash: candidateHash, phase: 'CONFIRMATION' as const };
    this.store.putRecord('runtime-experiment', id, next);
    if (pack.version === 3 && !pack.delegation && !pack.baselineRecipes)
      for (const slot of this.slots(id))
        if (
          pack.cases.find((c) => c.id === slot.caseId)?.split === 'CONFIRMATION' &&
          ![e.baselineHash, candidateHash].includes(slot.policyHash)
        )
          this.store.putRecord('evaluation-slot', slot.id, { ...slot, state: 'EXCLUDED' });
    this.store.appendEvent({
      taskId: null,
      type: 'EvaluationCandidateFrozen',
      payload: { experimentId: id, candidateHash },
    });
    return next;
  }
  finish(id: string) {
    const e = this.get(id);
    const saved = this.store.getRecord<{ hash: string }>('evaluation-result', id);
    if (saved)
      return {
        hash: saved.hash,
        report: this.store.getRecord<EvaluationReport>('evaluation-report', saved.hash)!,
      };
    if (e.phase !== 'CONFIRMATION' || !e.selectedHash)
      throw new HoraeError('EVAL_CONFIRMATION_REQUIRED', 'Freeze a candidate before confirmation');
    const pack = this.readPack(e),
      all = this.outcomes(id),
      cases = pack.cases.filter((c) => c.split === 'CONFIRMATION');
    const selectedArm = (pack.delegation?.armBindings ?? pack.baselineRecipes)?.find(
      (a) => a.policyHash === e.selectedHash,
    );
    const architectureOf = (c: EvaluationPack['cases'][number]) =>
      selectedArm?.architecture ?? c.architecture;
    const outcomes = all.filter((o) => cases.some((c) => c.id === o.caseId));
    if (
      cases.some((c) =>
        (pack.delegation || pack.baselineRecipes
          ? [e.baselineHash, ...e.candidateHashes]
          : [e.baselineHash, e.selectedHash]
        ).some((p) =>
          pack.version >= 2
            ? outcomes.filter((o) => o.caseId === c.id && o.policyHash === p).length !==
              (pack.confirmationDesign?.repetitions ?? pack.statistics!.repetitions)
            : !outcomes.some((o) => o.caseId === c.id && o.policyHash === p),
        ),
      )
    )
      throw new HoraeError(
        'EVAL_CONFIRMATION_INCOMPLETE',
        'Record failures and interruptions for unfinished cases too',
      );
    // Repeated attempts remain in both the denominator and the expense ledger; no best-attempt selection.
    const quality = (caseId: string, policyHash: string) => {
      const attempts = outcomes.filter((o) => o.caseId === caseId && o.policyHash === policyHash);
      const cost = sum(attempts.map((o) => o.cost));
      if (
        pack.version === 1 &&
        (cost.modelCalls + cost.verificationCalls > pack.limits.calls ||
          cost.elapsedMs > pack.limits.elapsedMs)
      )
        return 0;
      return attempts.filter((o) => o.status === 'PASS').length / attempts.length;
    };
    const groupOf = (c: EvaluationPack['cases'][number]) =>
      pack.version === 3 ? c.independentGroupId! : c.family;
    const statistics = pack.version === 3 ? undefined : pack.statistics;
    const families = [...new Set(cases.map(groupOf))];
    const differences = families.map((f) => {
      const group = cases.filter((c) => groupOf(c) === f);
      return (
        group.reduce(
          (n, c) => n + quality(c.id, e.selectedHash!) - quality(c.id, e.baselineHash),
          0,
        ) / group.length
      );
    });
    const { mean, lower95, upper95 } = familyInterval(differences, statistics);
    const architectures = [...new Set(cases.map(architectureOf))];
    const capabilities = architectures.flatMap((architecture) =>
      [
        ...new Set(
          cases
            .filter((c) => architectureOf(c) === architecture)
            .map((c) => c.capability ?? 'UNCLASSIFIED'),
        ),
      ].map((capability) => {
        const group = cases.filter(
          (c) =>
            architectureOf(c) === architecture && (c.capability ?? 'UNCLASSIFIED') === capability,
        );
        const baseline =
            group.reduce((n, c) => n + quality(c.id, e.baselineHash), 0) / group.length,
          candidate = group.reduce((n, c) => n + quality(c.id, e.selectedHash!), 0) / group.length;
        return { architecture, capability, baseline, candidate, difference: candidate - baseline };
      }),
    );
    const byArchitecture = architectures.map((architecture) => {
      const group = cases.filter((c) => architectureOf(c) === architecture),
        families = [...new Set(group.map(groupOf))];
      const interval = familyInterval(
        families.map((f) => {
          const members = group.filter((c) => groupOf(c) === f);
          return (
            members.reduce(
              (n, c) => n + quality(c.id, e.selectedHash!) - quality(c.id, e.baselineHash),
              0,
            ) / members.length
          );
        }),
        statistics,
      );
      return {
        architecture,
        familyCount: families.length,
        ...interval,
        eligible:
          interval.lower95 > (pack.confirmationDesign?.minimumImprovement ?? 0) &&
          !capabilities.some((c) => c.architecture === architecture && c.difference < 0),
      };
    });
    const criticalRegressions = cases
      .filter((c) => c.critical && quality(c.id, e.selectedHash!) < quality(c.id, e.baselineHash))
      .map((c) => c.id);
    const delegationComparisons = (pack.delegation?.armBindings ?? pack.baselineRecipes)
      ?.filter((a) => a.policyHash !== e.selectedHash)
      .map((a) => ({
        arm: a.arm,
        policyHash: a.policyHash,
        architecture: a.architecture,
        selectedArchitecture: selectedArm!.architecture,
        ...familyInterval(
          families.map((f) => {
            const members = cases.filter((c) => groupOf(c) === f);
            return (
              members.reduce(
                (n, c) => n + quality(c.id, e.selectedHash!) - quality(c.id, a.policyHash),
                0,
              ) / members.length
            );
          }),
          statistics,
        ),
        criticalRegressions: cases
          .filter((c) => c.critical && quality(c.id, e.selectedHash!) < quality(c.id, a.policyHash))
          .map((c) => c.id),
      }));
    const protocol = JSON.parse(this.artifacts.read(e.protocolHash).toString('utf8'));
    const verifiedProtocol =
      pack.version === 3 &&
      protocolVerified(
        this.store,
        this.artifacts,
        e.protocolHash,
        pack.confirmationDesign!.buildHash,
        pack.confirmationDesign!.requiredChecks,
      );
    const protocolPassed =
      pack.version === 3
        ? verifiedProtocol
        : protocol.kind === 'protocol-regression' &&
          protocol.exitCode === 0 &&
          Array.isArray(protocol.checks) &&
          protocol.checks.length > 0 &&
          protocol.checks.every((c: unknown) => typeof c === 'string');
    const trialTasks = experimentRecords<EvaluationTrial>(this.store, 'evaluation-trial', id).map(
      (t) => t.taskId,
    );
    const generationCost = new MemoryPolicyEvolutionAuthority(
      this.store,
      this.artifacts,
    ).searchCost(e.candidateHashes, trialTasks, true);
    const prefixPreparationCost = evaluationPrefixCost(this.store, id);
    const costs = sum([...all.map((o) => o.cost), generationCost, prefixPreparationCost]),
      withinBudget = costs.modelCalls + costs.verificationCalls <= e.maxCalls;
    const pending = outcomes.filter((o) => o.status === 'PENDING').length;
    const terminalCount = outcomes.filter((o) =>
      o.trialId
        ? !!this.store.getRecord('evaluation-trial-closed', o.trialId) || o.status !== 'PENDING'
        : o.status !== 'PENDING',
    ).length;
    const reasonCodes: string[] = [];
    if (pack.purpose !== 'MODEL_QUALITY') reasonCodes.push('MECHANISM_ONLY_NOT_MODEL_QUALITY');
    if (!outcomes.every((o) => !!o.trialId)) reasonCodes.push('REAL_RUN_COVERAGE_INCOMPLETE');
    if (pending) reasonCodes.push('TRIALS_PENDING');
    if (
      outcomes.some(
        (o) => o.gradingStatus === 'INCONCLUSIVE' || o.gradingStatus === 'HARNESS_ERROR',
      )
    )
      reasonCodes.push('GRADING_INCOMPLETE');
    if (
      pack.harnessComparison?.phase === 'PILOT' ||
      pack.delegation?.phase === 'PILOT' ||
      pack.confirmationDesign?.phase === 'PILOT'
    )
      reasonCodes.push('PILOT_NOT_CONFIRMATION');
    if (!protocolPassed) reasonCodes.push('PROTOCOL_FAILED');
    if (!withinBudget) reasonCodes.push('EXPERIMENT_BUDGET_EXCEEDED');
    if (
      pack.baselineRecipes &&
      delegationComparisons!.some(
        (c) =>
          c.lower95 <= (pack.confirmationDesign?.minimumImprovement ?? 0) ||
          c.criticalRegressions.length,
      )
    )
      reasonCodes.push('STRONG_BASELINES_UNCONFIRMED');
    if (criticalRegressions.length) reasonCodes.push('CRITICAL_REGRESSION');
    if (capabilities.some((c) => c.difference < 0)) reasonCodes.push('CAPABILITY_REGRESSION');
    if (!byArchitecture.every((a) => a.eligible)) reasonCodes.push('ARCHITECTURE_GAIN_UNCONFIRMED');
    if (lower95 <= (pack.confirmationDesign?.minimumImprovement ?? 0))
      reasonCodes.push('QUALITY_GAIN_UNCONFIRMED');
    if (
      pack.delegation &&
      (pack.delegation.phase !== 'CONFIRMATION' ||
        delegationComparisons!.some((c) => c.lower95 <= 0 || c.criticalRegressions.length))
    )
      reasonCodes.push('DELEGATION_BASELINES_UNCONFIRMED');
    const eligibleForDefault = reasonCodes.length === 0;
    const report: EvaluationReport = {
      ...(pack.version === 3 ? { prefixPreparationCost } : {}),
      ...(pack.version === 3
        ? {
            version: 3 as const,
            confirmationDesign: pack.confirmationDesign!,
            protocolVerified: verifiedProtocol,
            coverage: {
              planned: outcomes.length,
              started: outcomes.filter((o) => !!o.trialId).length,
              terminal: terminalCount,
              graded: outcomes.filter((o) => !!o.gradeHash).length,
              pending,
              infrastructureFailed: outcomes.filter((o) => o.status === 'HARNESS_ERROR').length,
              passed: outcomes.filter((o) => o.status === 'PASS').length,
              successLower: outcomes.filter((o) => o.status === 'PASS').length / outcomes.length,
              successUpper:
                (outcomes.filter((o) => o.status === 'PASS').length + pending) / outcomes.length,
            },
          }
        : {}),
      reasonCodes,
      ...(pack.harnessComparison ? { harnessComparison: pack.harnessComparison } : {}),
      ...(delegationComparisons ? { delegationComparisons } : {}),
      runBound: outcomes.every((o) => !!o.trialId),
      byArchitecture,
      capabilities,
      purpose: pack.purpose,
      architectures: selectedArm
        ? [selectedArm.architecture]
        : [...new Set(cases.map((c) => c.architecture))].sort(),
      experimentId: id,
      packHash: e.packHash,
      baselineHash: e.baselineHash,
      candidateHash: e.selectedHash,
      grader: pack.grader,
      split: 'CONFIRMATION',
      outcomes,
      searchCost: sum([
        ...all.filter((o) => !cases.some((c) => c.id === o.caseId)).map((o) => o.cost),
        generationCost,
        prefixPreparationCost,
      ]),
      familyCount: families.length,
      meanQualityDifference: mean,
      lower95,
      upper95,
      interval:
        pack.version === 3
          ? 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3'
          : (pack.statistics?.method ?? 'PAIRED_FAMILY_HOEFFDING_95'),
      criticalRegressions,
      protocolPassed,
      eligibleForDefault,
      reason: reasonCodes[0] ?? 'CONFIRMED_QUALITY_GAIN',
    };
    const hash = this.artifacts.put(canonicalJson(report)).hash;
    this.store.putRecord('evaluation-report', hash, report);
    if (!pending) {
      this.store.putRecord('evaluation-result', id, { hash });
      this.store.putRecord('runtime-experiment', id, { ...e, phase: 'COMPLETE' });
    }
    return { hash, report };
  }
}
