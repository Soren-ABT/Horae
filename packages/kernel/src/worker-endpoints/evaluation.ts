import { RoleCalibrationAuthority } from '../role-calibration.js';
import { ArtifactStore } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { RuntimeEvaluationAuthority } from '../runtime-evaluation.js';
import { EvaluationTrialAuthority } from '../evaluation-trials.js';
import { evaluationBuild } from '../evaluation-protocol.js';
import { registerBlindReview } from '../evaluation-grading.js';
import { captureMemoryCheckpoint } from '../evaluation-checkpoint.js';
import { evaluationTrace, interventionReport } from '../evaluation-diagnostics.js';
import { safetyPairReport } from '../evaluation-safety.js';
import { assessResearchCandidate } from '../action-research.js';
import { HoraeError } from '../../../contracts/src/index.js';
import type { Store } from '../../../storage/src/index.js';

export interface EvaluationRequestsPorts {
  store: Store;
  artifacts: ArtifactStore;
  engine: Pick<Engine, 'userGet' | 'userStop'>;
}

async function handleEvaluationBindTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as {
    experimentId: string;
    trial: Parameters<RuntimeEvaluationAuthority['bindTrial']>[1];
  };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).bindTrial(
    input.experimentId,
    input.trial,
  );
  return result;
}

async function handleEvaluationCheckpoint(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { taskId: string; destination: string };
  const checkpoint = captureMemoryCheckpoint(ports.store, ports.artifacts, input.taskId);
  await ports.store.backup(input.destination);
  result = checkpoint;
  return result;
}

async function handleEvaluationCloseTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { trialId: string; reason?: string };
  result = new EvaluationTrialAuthority(ports.store, ports.artifacts).close(
    input.trialId,
    input.reason,
  );
  return result;
}

async function handleEvaluationStopTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { trialId: string; reason: string };
  const trial = ports.store.getRecord<import('.././evaluation-trials.js').EvaluationTrial>(
    'evaluation-trial',
    input.trialId,
  );
  if (!trial) throw new HoraeError('EVAL_TRIAL_REQUIRED', 'Unknown trial');
  const current = ports.engine.userGet({ taskId: trial.taskId })!;
  if (current.run?.id === trial.runId && ['ACTIVE', 'PAUSING'].includes(current.run.state))
    ports.engine.userStop({
      taskId: trial.taskId,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      expectedRunId: trial.runId,
      action: 'INTERRUPT',
    });
  result = true;
  return result;
}

async function handleEvaluationHostError(
  ports: EvaluationRequestsPorts,
  raw?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = raw as {
    trialId: string;
    scopeId: string | null;
    code: string;
    message: string;
  };
  const trial = ports.store.getRecord<import('.././evaluation-trials.js').EvaluationTrial>(
    'evaluation-trial',
    input.trialId,
  );
  if (!trial) throw new HoraeError('EVAL_TRIAL_REQUIRED', 'Unknown trial');
  ports.store.appendEvent({
    taskId: trial.taskId,
    type: 'EvaluationHostFailed',
    payload: { ...input, message: input.message.slice(0, 2048) },
  });
  result = true;
  return result;
}

async function handleEvaluationImportTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { id: string; backupDirectory: string; trialId: string };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).importTrial(
    input.id,
    input.backupDirectory,
    input.trialId,
  );
  return result;
}

async function handleEvaluationReserveTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { id: string; slotId: string };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).reserveTrial(
    input.id,
    input.slotId,
  );
  return result;
}

async function handleEvaluationFailSlot(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { id: string; slotId: string; reason: string };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).failSlot(
    input.id,
    input.slotId,
    input.reason,
  );
  return result;
}

async function handleEvaluationIdentities(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { taskId: string; version?: number };
  const authority = new EvaluationTrialAuthority(ports.store, ports.artifacts);
  result = {
    resourcesHash: authority.resourceIdentity(input.taskId, input.version ?? 3),
    initialStateHash: authority.initialState(input.taskId, true, input.version ?? 3),
    buildHash: evaluationBuild(ports.artifacts),
  };
  return result;
}

async function handleEvaluationSelect(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { id: string; candidateHash: string };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).select(
    input.id,
    input.candidateHash,
  );
  return result;
}

async function handleEvaluationSettleTrial(
  ports: EvaluationRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const input = payload as { experimentId: string; trialId: string };
  result = new RuntimeEvaluationAuthority(ports.store, ports.artifacts).settleTrial(
    input.experimentId,
    input.trialId,
  );
  return result;
}
export const EvaluationRequests = {
  'evaluation.bindTrial': handleEvaluationBindTrial,
  'evaluation.checkpoint': handleEvaluationCheckpoint,
  'evaluation.closeTrial': handleEvaluationCloseTrial,
  'evaluation.stopTrial': handleEvaluationStopTrial,
  'evaluation.hostError': handleEvaluationHostError,
  'evaluation.importTrial': handleEvaluationImportTrial,
  'evaluation.calibrateRole': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    ports.store.transaction(() =>
      new RoleCalibrationAuthority(ports.store, ports.artifacts).confirm(payload),
    ),
  'evaluation.pack': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    new RuntimeEvaluationAuthority(ports.store, ports.artifacts).pack(payload),
  'evaluation.trace': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    evaluationTrace(ports.store, ports.artifacts, payload),
  'evaluation.safetyPairs': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    safetyPairReport(ports.store, ports.artifacts, String(payload)),
  'evaluation.interventions': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    interventionReport(ports.store, ports.artifacts, String(payload)),
  'evaluation.assessCandidate': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    assessResearchCandidate(
      ports.store,
      ports.artifacts,
      payload as Parameters<typeof assessResearchCandidate>[2],
    ),
  'evaluation.slots': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    new RuntimeEvaluationAuthority(ports.store, ports.artifacts).slots(String(payload)),
  'evaluation.registerBlindReview': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    registerBlindReview(ports.store, ports.artifacts, payload),
  'evaluation.reserveTrial': handleEvaluationReserveTrial,
  'evaluation.failSlot': handleEvaluationFailSlot,
  'evaluation.identities': handleEvaluationIdentities,
  'evaluation.start': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    new RuntimeEvaluationAuthority(ports.store, ports.artifacts).start(
      payload as Parameters<RuntimeEvaluationAuthority['start']>[0],
    ),
  'evaluation.cases': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    new RuntimeEvaluationAuthority(ports.store, ports.artifacts).cases(String(payload)),
  'evaluation.select': handleEvaluationSelect,
  'evaluation.finish': async (ports: EvaluationRequestsPorts, payload?: unknown) =>
    new RuntimeEvaluationAuthority(ports.store, ports.artifacts).finish(String(payload)),
  'evaluation.settleTrial': handleEvaluationSettleTrial,
};
