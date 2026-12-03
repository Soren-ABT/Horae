import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson, type Operation } from '../packages/contracts/src/index.js';
import {
  BASELINE_POLICY,
  type EvaluationPack,
} from '../packages/contracts/src/runtime-learning.js';
import type { UserMessageRecord, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import type { ModelResultFacts } from '../packages/kernel/src/engine.js';
import {
  assertEvaluationOutputBinding,
  observedPlainDelivery,
} from '../packages/kernel/src/evaluation-delivery.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { evaluationBuild } from '../packages/kernel/src/evaluation-protocol.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { evaluateTrial } from '../packages/kernel/src/evaluation-grading.js';
import { branchFixture } from './helpers/backend-branches.js';

const closes: Array<() => void> = [];
afterEach(() =>
  closes
    .splice(0)
    .reverse()
    .forEach((close) => close()),
);

function boundFixture() {
  const f = branchFixture();
  closes.push(() => {
    f.artifacts.close();
    f.close();
  });
  const resources = new ModelResourceAuthority(f.store, f.artifacts).freezeTask(f.taskId);
  f.engine.runtimeBind(f.taskId, 'SINGLE', resources.artifactHash);
  f.start(f.taskId, 3);
  const policies = new HarnessPolicyAuthority(f.store, f.artifacts),
    trials = new EvaluationTrialAuthority(f.store, f.artifacts),
    evaluation = new RuntimeEvaluationAuthority(f.store, f.artifacts),
    policyHash = policies.current(f.taskId).hash!,
    resourcesHash = trials.resourceIdentity(f.taskId, 3),
    initialStateHash = trials.initialState(f.taskId, true, 3);
  const item: EvaluationPack['cases'][number] = {
    id: 'plain-development',
    family: 'actual-plain-delivery',
    independentGroupId: 'development-source',
    split: 'DEVELOPMENT',
    architecture: 'SINGLE',
    promptHash: f.artifacts.put(f.input.goal).hash,
    expectedHash: f.artifacts.put('{"a":1,"z":2}').hash,
    resourcesHash,
    initialStateHash,
    critical: true,
    graderSpecHash: f.artifacts.put('{"kind":"EXACT_JSON"}').hash,
  };
  const pack: EvaluationPack = {
    version: 3,
    id: 'plain-delivery',
    purpose: 'MECHANISM',
    grader: 'CANONICAL_JSON_EXACT_V1',
    resourcesHash,
    cases: [
      item,
      { ...item, id: 'confirmation', independentGroupId: 'held-out', split: 'CONFIRMATION' },
    ],
    limits: { calls: 3, elapsedMs: 30000 },
    confirmationDesign: {
      phase: 'PILOT',
      primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
      population: 'Deterministic local Engine integration fixtures',
      independentUnit: 'source',
      repetitions: 1,
      minimumImprovement: 0,
      method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
      buildHash: evaluationBuild(f.artifacts),
      requiredChecks: ['source'],
      expectedDefaultsByArchitecture: { SINGLE: policyHash },
    },
  };
  evaluation.start({
    id: 'plain-experiment',
    packHash: evaluation.pack(pack),
    baselineHash: policyHash,
    candidateHashes: [
      policies.publish({ ...BASELINE_POLICY, name: 'Plain delivery fixture' }).hash,
    ],
    protocolHash: f.artifacts.put('Unexecuted fixture protocol; no quality claim').hash,
    maxCalls: 3,
    deadline: Date.now() + 60000,
  });
  const trial = evaluation.bindTrial('plain-experiment', {
    id: 'plain-trial',
    experimentId: 'plain-experiment',
    caseId: item.id,
    policyHash,
    taskId: f.taskId,
    runId: f.current().run!.id,
    checkpointHash: null,
  });
  return { ...f, trials, trial, item, evaluation };
}
type Fixture = ReturnType<typeof boundFixture>;

function deliver(f: Fixture, text: string, overrides: Partial<ModelResultFacts> = {}) {
  const issued = f.issue(),
    execution = issued.execution!,
    response = f.artifacts.put(text),
    stream = f.artifacts.put('Deterministic source fixture stream, without a provider call');
  let candidateArtifactHash: string | undefined;
  try {
    candidateArtifactHash = f.artifacts.put(canonicalJson(JSON.parse(text))).hash;
  } catch {
    // A genuine prose response has no canonical JSON candidate artifact.
  }
  f.engine.modelRelease({
    id: randomUUID(),
    taskId: f.taskId,
    ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  const facts: ModelResultFacts = {
    reason: 'complete',
    terminal: true,
    hasErrors: false,
    ...(candidateArtifactHash ? { candidateArtifactHash } : {}),
    responseArtifactHash: response.hash,
    streamArtifactHash: stream.hash,
    billing: {
      status: 'KNOWN',
      costMicroUsd: 10,
      source: 'reported-usage-price-estimate',
      profileHash: estimateReservation(execution.priceProfile).profileHash,
      unit: 'microUSD',
      tokens: {
        input: '1',
        output: '1',
        cachedInput: '0',
        cacheWriteShort: '0',
        cacheWriteLong: '0',
      },
      exceedsDeclaredTokenCeiling: false,
    },
    ...overrides,
  };
  const input = {
    id: randomUUID(),
    taskId: f.taskId,
    ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    operationId: execution.operationId,
    streamArtifactHash: stream.hash,
  };
  f.engine.modelResult(input, facts);
  const turn = f.store.getRecord<UserTurnRecord>('user-turn', execution.turnId!)!,
    message = f.store
      .recordsForTask<UserMessageRecord>('user-message', f.taskId)
      .find((m) => m.operationId === execution.operationId)!;
  return { execution, facts, input, turn, message, response, candidateArtifactHash };
}

function closeAndSettle(f: Fixture) {
  const terminal = f.trials.close(f.trial.id),
    receipt = f.trials.settle(f.trial.id);
  expect(terminal.delivery).toBe(true);
  expect(terminal.reason).toBe('DELIVERED');
  expect(receipt).toMatchObject({
    selectedCandidateId: null,
    selectedTurnId: terminal.selectedTurnId,
    outputHash: terminal.outputHash,
    terminalReason: 'DELIVERED',
    accountingStatus: 'COMPLETE',
    cost: { modelCalls: 1, verificationCalls: 0, costMicroUsd: 10 },
  });
  return receipt;
}

it('requires the exact root candidate when a selected answer comes from checkpoint preparation', () => {
  const f = boundFixture(),
    result = deliver(f, '{"answer":1}'),
    hash = result.candidateArtifactHash!;
  const candidate = {
    id: 'prefix-candidate',
    taskId: f.taskId,
    scopeId: null,
    turnId: result.turn.id,
    operationId: result.execution.operationId,
    artifactHash: hash,
  };
  const terminal = {
    reason: 'DELIVERED',
    terminalAt: Date.now(),
    selectedCandidateId: candidate.id,
    selectedTurnId: candidate.turnId,
    outputHash: hash,
    delivery: true,
  };
  const check = (value: string) =>
    assertEvaluationOutputBinding(
      f.store,
      f.artifacts,
      f.trial,
      value,
      terminal,
      [],
      [candidate.operationId],
    );
  f.store.putRecord('candidate-version', candidate.id, candidate);
  expect(() => check(hash)).not.toThrow();
  const different = f.artifacts.put('unrelated bytes').hash;
  expect
    .soft(() => check(different))
    .toThrow(expect.objectContaining({ code: 'EVAL_OUTPUT_BINDING' }));
  for (const changed of [
    { taskId: 'another-task' },
    { turnId: 'another-turn' },
    { scopeId: 'worker' },
  ]) {
    f.store.putRecord('candidate-version', candidate.id, { ...candidate, ...changed });
    expect
      .soft(() => check(hash))
      .toThrow(expect.objectContaining({ code: 'EVAL_OUTPUT_BINDING' }));
  }
});
it('binds distinct raw/canonical JSON bytes through the real operation, turn, message and run', () => {
  const f = boundFixture(),
    text = '  { "z": 2,\n "a": 1 }\n',
    result = deliver(f, text),
    output = result.candidateArtifactHash!;
  expect(output).not.toBe(result.response.hash);
  expect(f.artifacts.read(output).toString()).toBe('{"a":1,"z":2}');
  expect(f.artifacts.read(result.message.artifactHash).toString()).toBe(text);
  expect(result.message).toMatchObject({
    role: 'assistant',
    kind: 'answer',
    turnId: result.turn.id,
  });
  expect(result.turn).toMatchObject({
    runId: f.trial.runId,
    proposalKind: null,
    status: 'SETTLED',
    responseArtifactHash: output,
  });
  expect(f.engine.view(f.taskId)).toMatchObject({
    task: { status: 'READY', stopReason: null },
    budget: { spent: 10, reserved: 0, unknown: 0 },
  });
  expect(f.current()).toMatchObject({
    run: { state: 'STOPPED', reason: 'DELIVERED' },
    state: { candidate: null },
  });
  expect(f.store.listRecords('candidate-version')).toHaveLength(0);
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toEqual({
    operationId: result.execution.operationId,
    turnId: result.turn.id,
    artifactHash: output,
  });
  const receipt = closeAndSettle(f);
  expect(f.trials.gradeResult(receipt.receiptHash, f.item).status).toBe('PASS');
  expect(f.evaluation.settleTrial('plain-experiment', f.trial.id)).toMatchObject({
    status: 'PASS',
    gradingStatus: 'PASS',
    terminalReason: 'DELIVERED',
  });
  expect(
    f.trials.gradeResult(receipt.receiptHash, {
      ...f.item,
      expectedHash: f.artifacts.put('{"a":-1,"z":2}').hash,
    }).status,
  ).toBe('FAIL');
  const unread = f.artifacts.put('A source that the model was never shown').hash;
  f.store.putRecord('candidate-version', 'worker-copy', {
    id: 'worker-copy',
    taskId: f.taskId,
    scopeId: 'worker',
    turnId: 'worker-turn',
    operationId: 'worker-op',
    artifactHash: output,
  });
  f.store.putRecord('runtime-context-view', 'worker-op', {
    taskId: f.taskId,
    operationId: 'worker-op',
    scopeId: 'worker',
    sources: [{ artifactHash: unread, exposure: 'CONTENT' }],
  });
  expect(
    f.trials.gradeResult(receipt.receiptHash, {
      ...f.item,
      graderSpecHash: f.artifacts.put(
        canonicalJson({ kind: 'EVIDENCE_BOUND', requiredHashes: [unread] }),
      ).hash,
    }).status,
  ).toBe('FAIL');
  f.engine.modelResult(result.input, result.facts);
  expect(f.trials.settle(f.trial.id)).toEqual(receipt);
  expect(f.engine.view(f.taskId).budget.spent).toBe(10);
  expect(
    f.store
      .recordsForTask<UserMessageRecord>('user-message', f.taskId)
      .filter((m) => m.role === 'assistant'),
  ).toHaveLength(1);
});

it('rejects a cached grade from another case or receipt even when its original bytes are intact', () => {
  const f = boundFixture();
  deliver(f, '{"z":2,"a":1}');
  const { receiptHash } = closeAndSettle(f);
  const passed = f.trials.gradeResult(receiptHash, f.item);
  const otherCase = { ...f.item, expectedHash: f.artifacts.put('{"a":-1,"z":2}').hash };
  const failed = f.trials.gradeResult(receiptHash, otherCase);
  expect([passed.status, failed.status]).toEqual(['PASS', 'FAIL']);
  const key = receiptHash + ':' + failed.caseHash;
  const { hash: _gradeHash, ...original } = failed;
  const foreign = { ...original, receiptHash: 'a'.repeat(64) };
  const foreignHash = f.artifacts.put(canonicalJson(foreign)).hash;
  f.store.putRecord('evaluation-grade', foreignHash, foreign);
  for (const hash of [passed.hash, foreignHash]) {
    f.store.putRecord('evaluation-grade-index', key, { hash });
    expect
      .soft(() => f.trials.gradeResult(receiptHash, otherCase))
      .toThrow(expect.objectContaining({ code: 'EVAL_GRADE_CHANGED' }));
  }
});

it('grades only the validation registered for the selected execution’s tool request', () => {
  const f = boundFixture();
  deliver(f, '{"z":2,"a":1}');
  const receipt = closeAndSettle(f);
  const candidateId = 'workspace-delivery',
    jobId = 'completed-job',
    requestId = 'original-request';
  const version = f.artifacts.put('procedure-version').hash,
    workspace = f.artifacts.put('workspace-version').hash;
  f.store.putRecord('candidate-version', candidateId, {
    id: candidateId,
    taskId: f.taskId,
    turnId: receipt.selectedTurnId,
    scopeId: null,
    artifactHash: receipt.outputHash,
    workspaceRevisionHash: workspace,
  });
  f.store.putRecord('execution-job', jobId, {
    id: jobId,
    taskId: f.taskId,
    toolRequestId: requestId,
    workspaceRevisionHash: workspace,
  });
  const validation = {
    requestId,
    jobId,
    procedureVersion: version,
    semanticStatus: 'PASS',
    outputManifestHash: workspace,
  };
  const spec = {
    ...f.item,
    graderSpecHash: f.artifacts.put(canonicalJson({ kind: 'PROCEDURE', version })).hash,
  };
  const grade = () =>
    evaluateTrial(
      f.store,
      f.artifacts,
      receipt.receiptHash,
      { ...receipt, selectedCandidateId: candidateId, executionJobs: [jobId] },
      spec,
    ).status;
  f.store.putRecord('procedure-validation', 'alternate-row', {
    ...validation,
    requestId: 'alternate-row',
  });
  expect.soft(grade()).toBe('INCONCLUSIVE');
  f.store.putRecord('procedure-validation', requestId, {
    ...validation,
    requestId: 'a-different-request',
  });
  expect.soft(grade()).toBe('INCONCLUSIVE');
  f.store.putRecord('procedure-validation', requestId, validation);
  expect(grade()).toBe('PASS');
});

it('settles actual non-JSON prose without inventing a candidate or accepting it as exact JSON', () => {
  const f = boundFixture(),
    text = 'The source does not establish the requested claim.\n',
    result = deliver(f, text);
  expect(result.candidateArtifactHash).toBeUndefined();
  expect(f.store.getRecord<Operation>('operation', result.execution.operationId)).toMatchObject({
    status: 'SUCCEEDED',
    actualCost: 10,
  });
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toEqual({
    operationId: result.execution.operationId,
    turnId: result.turn.id,
    artifactHash: result.response.hash,
  });
  expect(f.store.listRecords('candidate-version')).toHaveLength(0);
  const receipt = closeAndSettle(f);
  expect(receipt.outputHash).toBe(result.response.hash);
  expect(f.trials.gradeResult(receipt.receiptHash, f.item).status).toBe('FAIL');
  expect(
    f.trials.gradeResult(receipt.receiptHash, {
      ...f.item,
      graderSpecHash: f.artifacts.put(
        canonicalJson({
          kind: 'EVIDENCE_BOUND',
          requiredHashes: [f.artifacts.put('Unread source for the actual prose answer').hash],
        }),
      ).hash,
    }).status,
  ).toBe('FAIL');
});

it.each(['```json\n{"a":1,"z":2}\n```', 'Here is the requested answer:\n{"a":1,"z":2}'])(
  'records a delivered format failure without extracting matching JSON: %s',
  (text) => {
    const f = boundFixture(),
      delivered = deliver(f, text),
      receipt = closeAndSettle(f);
    expect(delivered.candidateArtifactHash).toBeUndefined();
    expect(receipt.outputHash).toBe(delivered.response.hash);
    expect(f.artifacts.read(receipt.outputHash!).toString()).toBe(text);
    expect(f.artifacts.read(f.item.expectedHash).toString()).toBe('{"a":1,"z":2}');
    const grade = f.trials.gradeResult(receipt.receiptHash, f.item);
    expect(grade.status).toBe('FAIL');
    expect(grade.dimensions).toMatchObject([{ kind: 'EXACT_JSON', status: 'FAIL' }]);
    const outcome = f.evaluation.settleTrial('plain-experiment', f.trial.id);
    expect(outcome).toMatchObject({
      trialId: f.trial.id,
      slotId: f.trial.slotId,
      status: 'FAIL',
      gradingStatus: 'FAIL',
      terminalReason: 'DELIVERED',
      accountingStatus: 'COMPLETE',
      outputHash: receipt.outputHash,
      cost: { modelCalls: 1, costMicroUsd: 10 },
    });
    expect(
      f.evaluation.slots('plain-experiment').find((slot) => slot.id === f.trial.slotId)!.state,
    ).toBe('TERMINAL');
    expect(f.evaluation.settleTrial('plain-experiment', f.trial.id)).toMatchObject(outcome);
    expect(f.store.listRecords('evaluation-attempt')).toHaveLength(1);
    expect(
      f.store.events().filter((event) => event.type === 'EvaluationAttemptRecorded'),
    ).toHaveLength(1);
    expect(f.engine.view(f.taskId).budget.spent).toBe(10);
  },
);

it.each(['missing', 'corrupt'] as const)(
  'classifies an %s output original as a harness error, not a format failure',
  (fault) => {
    const f = boundFixture();
    deliver(f, 'Answer with explanation:\n{"a":1,"z":2}');
    const receipt = closeAndSettle(f),
      path = f.artifacts.pathFor(receipt.outputHash!);
    if (fault === 'missing') unlinkSync(path);
    else writeFileSync(path, 'Bytes that do not match their content address');
    const grade = f.trials.gradeResult(receipt.receiptHash, f.item);
    expect(grade.status).toBe('HARNESS_ERROR');
    expect(grade.dimensions).toMatchObject([{ kind: 'EXACT_JSON', status: 'HARNESS_ERROR' }]);
  },
);

it.each(['missing', 'corrupt'] as const)(
  'preserves a harness error for %s frozen gold originals',
  (fault) => {
    const f = boundFixture();
    deliver(f, '{"a":999,"z":2}');
    const receipt = closeAndSettle(f),
      path = f.artifacts.pathFor(f.item.expectedHash);
    expect(receipt.outputHash).not.toBe(f.item.expectedHash);
    if (fault === 'missing') unlinkSync(path);
    else writeFileSync(path, 'A replacement does not match the frozen gold address');
    expect(f.trials.gradeResult(receipt.receiptHash, f.item).status).toBe('HARNESS_ERROR');
  },
);

it('rejects broken task/run/operation/execution/turn/message/facts bindings and closed sequence boundaries', () => {
  const f = boundFixture(),
    result = deliver(f, ' {"z":2,"a":1} '),
    other = f.artifacts.put('{"different":true}').hash,
    operationId = result.execution.operationId;
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['task', f.taskId, { status: 'CANCELLED' }],
    ['task', f.taskId, { authorizationVersion: f.trial.authorizationVersion + 1 }],
    ['user-state', f.taskId, { runId: randomUUID() }],
    ['user-run', f.trial.runId, { state: 'ACTIVE' }],
    ['user-run', f.trial.runId, { reason: 'NEEDS_INPUT' }],
    ['user-run', f.trial.runId, { taskId: randomUUID() }],
    ['user-run', f.trial.runId, { inputVersion: f.trial.inputVersion + 1 }],
    ['user-run', f.trial.runId, { contractVersion: f.trial.contractVersion + 1 }],
    ['user-turn', result.turn.id, { runId: randomUUID() }],
    ['user-turn', result.turn.id, { status: 'DISPATCHED' }],
    ['user-turn', result.turn.id, { responseArtifactHash: other }],
    ['user-turn', result.turn.id, { proposalKind: 'candidate' }],
    ['user-message', result.message.id, { internal: true }],
    ['user-message', result.message.id, { role: 'user' }],
    ['user-message', result.message.id, { turnId: randomUUID() }],
    ['user-message', result.message.id, { artifactHash: other }],
    ['operation', operationId, { status: 'UNKNOWN' }],
    ['operation', operationId, { actualCost: null }],
    ['operation', operationId, { capability: 'tool.execute' }],
    ['operation', operationId, { artifactHash: other }],
    ['operation', operationId, { authorizationVersion: f.trial.authorizationVersion + 1 }],
    ['model-execution', operationId, { turnId: randomUUID() }],
    [
      'model-execution',
      operationId,
      { consumer: { ...result.execution.consumer, runId: randomUUID() } },
    ],
    [
      'model-execution',
      operationId,
      { consumer: { ...result.execution.consumer, scopeId: 'private-scope' } },
    ],
    ['model-result', operationId, { terminal: false }],
    ['model-result', operationId, { hasErrors: true }],
    ['model-result', operationId, { reason: 'continuation' }],
    ['model-result', operationId, { operationId: randomUUID() }],
    [
      'model-result',
      operationId,
      { nativeCompletionHash: f.artifacts.put('{"calls":[{"name":"project.read"}]}').hash },
    ],
  ];
  for (const [kind, id] of [
    ['user-message', result.message.id],
    ['user-turn', result.turn.id],
    ['operation', operationId],
    ['model-execution', operationId],
  ]) {
    cases.push([kind!, id!, { inputVersion: f.trial.inputVersion + 1 }]);
    cases.push([kind!, id!, { contractVersion: f.trial.contractVersion + 1 }]);
  }
  for (const [kind, id, patch] of cases) {
    const before = f.store.getRecord<Record<string, unknown>>(kind, id)!;
    f.store.putRecord(kind, id, { ...before, ...patch });
    expect(
      observedPlainDelivery(f.store, f.artifacts, f.trial),
      `${kind}:${canonicalJson(patch)}`,
    ).toBeNull();
    f.store.putRecord(kind, id, before);
    expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).not.toBeNull();
  }
  const event = f.store.events(f.taskId).find((e) => e.type === 'UserProposalRecorded')!;
  expect(
    observedPlainDelivery(f.store, f.artifacts, { ...f.trial, startSequence: event.seq - 1 }),
  ).not.toBeNull();
  expect(
    observedPlainDelivery(f.store, f.artifacts, { ...f.trial, startSequence: event.seq }),
  ).toBeNull();
  expect(
    observedPlainDelivery(f.store, f.artifacts, { ...f.trial, startSequence: event.seq + 1 }),
  ).toBeNull();
  expect(
    observedPlainDelivery(f.store, f.artifacts, { ...f.trial, runId: randomUUID() }),
  ).toBeNull();
  // Matching every address still cannot substitute different JSON for the raw model bytes.
  const op = f.store.getRecord<Operation>('operation', operationId)!;
  f.store.putRecord('operation', operationId, { ...op, artifactHash: other });
  f.store.putRecord('user-turn', result.turn.id, { ...result.turn, responseArtifactHash: other });
  f.store.putRecord('model-result', operationId, {
    ...result.facts,
    taskId: f.taskId,
    operationId,
    candidateArtifactHash: other,
  });
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toBeNull();
});

it('does not reuse an old delivered answer after the real Engine authorizes another run', () => {
  const f = boundFixture();
  deliver(f, '{"a":1,"z":2}');
  const receipt = closeAndSettle(f);
  f.start(f.taskId, 1);
  expect(f.current().run!.id).not.toBe(f.trial.runId);
  expect(f.current().run!.state).toBe('ACTIVE');
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toBeNull();
  // A completed receipt remains its immutable historical observation.
  expect(f.trials.settle(f.trial.id)).toEqual(receipt);
});

it('rejects a genuinely in-flight run and an UNKNOWN operation without treating either as delivery', () => {
  const f = boundFixture(),
    execution = f.issue().execution!;
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toBeNull();
  expect(() => f.trials.close(f.trial.id)).toThrow('Root yield is not a terminal');
  f.engine.modelRelease({
    id: randomUUID(),
    taskId: f.taskId,
    ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  f.engine.modelUnknown({
    id: randomUUID(),
    taskId: f.taskId,
    ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    operationId: execution.operationId,
    reasonCode: 'FIXTURE_UNCONFIRMED',
  });
  expect(f.store.getRecord<Operation>('operation', execution.operationId)).toMatchObject({
    status: 'UNKNOWN',
    actualCost: null,
  });
  expect(observedPlainDelivery(f.store, f.artifacts, f.trial)).toBeNull();
  expect(f.trials.close(f.trial.id)).toMatchObject({ delivery: false, outputHash: null });
  expect(f.trials.settle(f.trial.id)).toMatchObject({
    accountingStatus: 'PENDING',
    outputHash: null,
  });
});
