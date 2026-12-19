import { replayRouting, replaySpeech } from './helpers/discussion-replay.js';
import { addDialogueImage, fixtureJpeg } from './fixtures/reasoning-image.js';
import { buildRequest } from '../packages/providers/src/adapter.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { createAndStartResourceTask } from '../packages/kernel/src/task-resource-open.js';
import { canonicalJson, type ModelExecutionRecord } from '../packages/contracts/src/index.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { setToolRuleLayer } from '../packages/kernel/src/tool-rule-state.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { reasoningContextRetentionPolicy } from '../packages/kernel/src/retention-reasoning-context.js';

const envs: Array<{ store: Store; dir: string }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-ultra-reasoning-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
function setup(
  withPool = true,
  nativeVision = false,
  single = false,
  oneReasoner = false,
  reasoningWindow?: number,
) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-ultra-reasoning-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  const id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    navigation = new NavigationAuthority(store, artifacts, owner);
  const resources = new ModelResourceAuthority(store, artifacts),
    approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  envs.push({ store, dir });
  resources.saveApi(
    {
      version: 2,
      id: 'api',
      revision: 1,
      label: 'Offline',
      provider: 'openai',
      endpoint: 'https://offline.example/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'account',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  for (const model of ['commander', 'worker', 'reasoner', 'critic', 'synthesis'])
    resources.saveModel({
      id: model,
      apiConnectionId: 'api',
      model,
      maxOutputTokens: 1000,
      ...(nativeVision && model === 'reasoner'
        ? { capabilities: { nativeTools: true, vision: true } }
        : {}),
      ...(reasoningWindow && model === 'reasoner'
        ? { capabilities: { contextTokens: reasoningWindow, nativeTools: false } }
        : {}),
    });
  for (const [role, model] of [
    ['COMMANDER', 'commander'],
    ['LARGE_EXECUTOR', 'worker'],
    ['REASONING', 'reasoner'],
  ] as const) {
    if (role === 'REASONING' && !withPool) continue;
    resources.savePool({
      role,
      expectedRevision: 0,
      members: (role === 'REASONING' && !oneReasoner
        ? ['reasoner', 'critic', 'synthesis']
        : [model]
      ).map((modelEntryId) => ({ modelEntryId })),
      defaultModelEntryId: model,
    });
  }
  const taskId = randomUUID();
  const opened = store.transaction(() =>
    createAndStartResourceTask(
      engine,
      navigation,
      {
        requestId: randomUUID(),
        taskId,
        goal: 'Deliver the local obligations.',
        strategy: single ? 'SINGLE' : 'ULTRA',
        autoReasoning: !single,
      },
      approvals,
      resources,
    ),
  );
  const spawn = (scopeId: string) => {
    const c = engine.userCluster({ taskId });
    return engine.userClusterAction({
      id: randomUUID(),
      taskId,
      planId: c.plan!.id,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId: 'root',
      scopeEpoch: c.plan!.revision,
      action: {
        kind: 'spawn',
        scopeId,
        roleId: 'large-executor',
        packet: {
          goal: `Private ${scopeId} task`,
          criterionIds: ['human-delivery'],
          acceptance: ['Return checkable work'],
          facts: [`private-${scopeId}-fact`],
          obligations: [],
          artifactHashes: [],
        },
      },
    });
  };
  const childNext = (scopeId: string) => {
    const c = engine.userCluster({ taskId });
    return engine.clusterNext({
      id: randomUUID(),
      taskId,
      planId: c.plan!.id,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      scopeId,
      scopeEpoch: c.scopes.find((s) => s.id === scopeId)!.epoch,
    });
  };
  const next = () =>
    engine.userNextTurn({
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      runId: opened.runId,
    });
  const release = (execution: ModelExecutionRecord) => {
    const lease = resources.credential(execution.config.id, execution.config.revision)!;
    engine.modelRelease({
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
  };
  const settle = (execution: ModelExecutionRecord, proposal: WorkProposal) => {
    if (
      engine.view(taskId).operations.find((o) => o.id === execution.operationId)?.status ===
      'ADMITTED'
    )
      release(execution);
    const a = artifacts.put(canonicalJson(proposal)),
      stream = artifacts.put('Offline synthetic Engine settlement, no SDK or external request.');
    engine.modelResult(
      {
        id: randomUUID(),
        taskId,
        ownerEpoch: engine.view(taskId).task.ownerEpoch,
        operationId: execution.operationId,
        candidateArtifactHash: a.hash,
        streamArtifactHash: stream.hash,
      },
      {
        reason: 'complete',
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: a.hash,
        responseArtifactHash: a.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'UNPRICED',
          costMicroUsd: null,
          unit: 'modelCalls',
          reason: 'PRICE_NOT_CONFIGURED',
          profileHash: execution.priceProfileHash,
        },
      },
    );
  };
  const request = (scopeId = 'a', modelId?: string) => {
    const n = childNext(scopeId),
      prompt = n.execution!.request.prompt;
    const packet = JSON.parse(
      prompt.split('\nBEGIN_CLUSTER_PACKET\n')[1].split('\nEND_CLUSTER_PACKET')[0],
    );
    const proposal: WorkProposal = {
      version: 1,
      kind: 'request_reasoning',
      message: 'Check one premise',
      frontier: { summary: 'Need a bounded lemma', nextSteps: [], unresolved: ['lemma'] },
      requestReasoning: {
        ...(modelId ? { modelId } : {}),
        question: 'Does this premise support the lemma?',
        reason: 'Check an intermediate claim',
        premiseVersion: packet.reasoningRequest.consumer.premiseVersion,
      },
    };
    settle(n.execution!, proposal);
    engine.clusterObserve({ taskId, operationId: n.execution!.operationId });
    return n;
  };
  return {
    engine,
    resources,
    taskId,
    store,
    artifacts,
    spawn,
    childNext,
    next,
    release,
    settle,
    request,
  };
}
const advice: WorkProposal = {
  version: 1,
  kind: 'candidate',
  message: 'An unverified conditional lemma.',
  frontier: { summary: 'Requires independent validation', nextSteps: [], unresolved: ['check'] },
  reasoningReport: {
    result: 'PARTIAL',
    claims: [{ id: 'claim', text: 'The condition may suffice.' }],
    assumptions: [],
    unresolved: ['Validate the boundary'],
  },
};

it('runs a worker request through the real Engine and returns to that worker without modifying root work', () => {
  const e = setup();
  e.spawn('a');
  e.spawn('b');
  e.request();
  const root = e.engine.userGet({ taskId: e.taskId })!.state;
  expect(
    e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === 'a')?.reasoningWait,
  ).toBeDefined();
  const local = e.next();
  expect(local.execution?.binding.model).toBe('reasoner');
  expect(local.turn?.reasoning?.consumer?.scopeId).toBe('a');
  expect(local.execution?.request.prompt).toContain('private-a-fact');
  expect(local.execution?.request.prompt).not.toContain('private-b-fact');
  e.settle(local.execution!, advice);
  const response = e.next();
  expect(response.execution?.binding.model).toBe('worker');
  expect(response.turn?.reasoningAdvisory?.consumer?.scopeId).toBe('a');
  const marker = response.turn!.reasoningAdvisory!;
  e.settle(response.execution!, {
    version: 1,
    kind: 'progress',
    message: 'Retain as a hypothesis.',
    frontier: {
      summary: 'Continue local verification',
      nextSteps: ['Check boundary'],
      unresolved: ['lemma'],
    },
    reasoningDisposition: {
      workUnitId: marker.workUnitId,
      workUnitEpoch: marker.workUnitEpoch,
      reportArtifactHash: marker.reportArtifactHash,
      decision: 'USE_AS_HYPOTHESIS',
      reason: 'Not independently proved.',
    },
  });
  const c = e.engine.userCluster({ taskId: e.taskId });
  expect(c.scopes.find((s) => s.id === 'a')?.reasoningWait).toBeUndefined();
  expect(c.scopes.find((s) => s.id === 'a')?.frontier?.summary).toBe('Continue local verification');
  expect(c.scopes.find((s) => s.id === 'b')?.frontier).toBeNull();
  const after = e.engine.userGet({ taskId: e.taskId })!;
  expect(after.state.frontier).toEqual(root.frontier);
  expect(after.state.candidate).toEqual(root.candidate);
  expect(after.reasoningAdvisories[0]?.status).toBe('DISPOSITIONED');
  expect(after.view.budget.spent).toBe(3);
  const completed = e.engine.userReasoningGet({
    taskId: e.taskId,
    workUnitId: marker.workUnitId,
  }).unit;
  e.engine.userReasoningPolicyConfigure({
    taskId: e.taskId,
    expectedRevision: after.view.task.revision,
    mode: 'OFF',
    reason: 'Disable new automatic reasoning; preserve prior disposition.',
  });
  expect(
    e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: marker.workUnitId }).unit,
  ).toEqual(completed);
  expect(e.engine.userGet({ taskId: e.taskId })!.reasoningAdvisories[0]?.status).toBe(
    'DISPOSITIONED',
  );
  expect(e.childNext('a').execution).not.toBeNull();
});

it('allows a sibling worker to proceed while its peer waits for reasoning', () => {
  const e = setup();
  e.spawn('a');
  e.spawn('b');
  e.request();
  expect(e.childNext('a').execution).toBeNull();
  expect(e.childNext('b').execution).not.toBeNull();
});

it('an empty frozen reasoning pool keeps the worker runnable without allocating helper calls', () => {
  const e = setup(false);
  e.spawn('a');
  e.request();
  expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(0);
  expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]?.reasoningWait).toBeUndefined();
  expect(e.engine.view(e.taskId).budget.spent).toBe(1);
});

it('an out-of-pool model suggestion is refused locally without losing the settled worker proposal', () => {
  const e = setup();
  e.spawn('a');
  e.request('a', 'commander');
  expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(0);
  expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]?.reasoningWait).toBeUndefined();
  expect(e.engine.userGet({ taskId: e.taskId })!.run?.state).toBe('ACTIVE');
  expect(e.engine.view(e.taskId).budget.spent).toBe(1);
  expect(e.childNext('a').execution).not.toBeNull();
});

it.each(['tool', 'request_reasoning'] as const)(
  'a scoped helper cannot perform %s or stop unrelated root work',
  (kind) => {
    const e = setup();
    e.spawn('a');
    e.request();
    const local = e.next();
    e.settle(local.execution!, {
      version: 1,
      kind,
      message: 'Invalid helper request',
      frontier: { summary: 'Do not adopt this', nextSteps: [], unresolved: [] },
      ...(kind === 'tool'
        ? {
            tool: {
              name: 'project.read' as const,
              arguments: { path: 'private.txt', offsetBytes: 0, maxBytes: 100 },
            },
          }
        : {
            requestReasoning: {
              question: 'Recurse',
              reason: 'Invalid helper delegation',
              premiseVersion: local.turn!.reasoning!.consumer!.premiseVersion,
            },
          }),
    });
    expect(
      e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: local.turn!.reasoning!.workUnitId })
        .unit.state,
    ).toBe('FAILED');
    const current = e.engine.userGet({ taskId: e.taskId })!;
    expect(current.run?.state).toBe('ACTIVE');
    expect(current.totalTools).toBe(0);
    expect(current.state.candidate).toBeNull();
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]?.reasoningWait).toBeUndefined();
    expect(e.childNext('a').execution).not.toBeNull();
  },
);

it('refuses late helper release after the consumer is cancelled', () => {
  const e = setup();
  e.spawn('a');
  e.request();
  const local = e.next();
  const c = e.engine.userCluster({ taskId: e.taskId });
  e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: c.plan!.revision,
    action: { kind: 'cancel', target: 'a', reason: 'Stop this local work' },
  });
  expect(
    e.engine.view(e.taskId).operations.find((o) => o.id === local.execution!.operationId)?.status,
  ).toBe('CANCELLED');
  expect(
    e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: local.turn!.reasoning!.workUnitId })
      .unit.state,
  ).toBe('CANCELLED');
});

it('preserves the real settled call but ignores a late helper result after its consumer is cancelled', () => {
  const e = setup();
  e.spawn('a');
  e.request();
  const local = e.next();
  e.release(local.execution!);
  const c = e.engine.userCluster({ taskId: e.taskId });
  e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: c.plan!.revision,
    action: { kind: 'cancel', target: 'a', reason: 'Cancel the original consumer.' },
  });
  e.settle(local.execution!, advice);
  expect(
    e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: local.turn!.reasoning!.workUnitId })
      .unit.state,
  ).toBe('CANCELLED');
  expect(e.engine.userGet({ taskId: e.taskId })!.reasoningAdvisories).toEqual([]);
  expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
  expect(e.engine.view(e.taskId).budget.spent).toBe(2);
});

it.each([false, true])(
  'restart recovery does not replay scoped reasoning (released=%s)',
  (released) => {
    const e = setup();
    e.spawn('a');
    e.request();
    const local = e.next();
    if (released) e.release(local.execution!);
    e.engine.recoverUserRuns();
    expect(e.next().execution).toBeNull();
    const current = e.engine.userGet({ taskId: e.taskId })!;
    expect(current.run?.state).toBe('PAUSED');
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === local.execution!.operationId)?.status,
    ).toBe(released ? 'UNKNOWN' : 'CANCELLED');
    expect(e.engine.userCluster({ taskId: e.taskId }).scopes[0]?.reasoningWait).toBeUndefined();
    expect(current.state.candidate).toBeNull();
  },
);

it('the commander can request its own bounded pool reasoning and retain its model on return', () => {
  const e = setup(),
    first = e.next();
  const packet = JSON.parse(
    first.execution!.request.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET')[0],
  );
  const consumer = packet.cluster.reasoningRequest.consumer;
  e.settle(first.execution!, {
    version: 1,
    kind: 'request_reasoning',
    message: 'Check the integration premise.',
    frontier: { summary: 'Bounded planning question', nextSteps: [], unresolved: ['premise'] },
    requestReasoning: {
      question: 'Does the premise allow independent work?',
      reason: 'Bound the dependency.',
      premiseVersion: consumer.premiseVersion,
    },
  });
  const local = e.next();
  expect(local.execution?.binding.model).toBe('reasoner');
  expect(local.turn?.reasoning?.consumer?.scopeId).toBe('root');
  e.settle(local.execution!, advice);
  const response = e.next();
  expect(response.execution?.binding.model).toBe('commander');
  expect(response.turn?.reasoningAdvisory?.consumer?.scopeId).toBe('root');
});

function modernRequest(e: ReturnType<typeof setup>, mode: 'MANUAL' | 'AUTO' = 'MANUAL') {
  e.engine.userReasoningPolicyConfigure({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    mode,
    dialogue: { enabled: mode === 'AUTO', maxDiscussionRounds: 2 },
    reason: 'Use the current resource policy.',
  });
  const current = e.engine.userGet({ taskId: e.taskId })!;
  return {
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run!.id,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    question: 'Which boundary still needs validation?',
  };
}

it('returns a bounded partial single-pass report to the requesting root without an approval gate', () => {
  const e = setup();
  const input = modernRequest(e);
  const unit = e.engine.userReasoningStart({
    ...input,
    modelEntryId: 'critic',
    execution: { kind: 'SINGLE' },
    maxCalls: 1,
  });
  expect(unit.unit.singlePass).toBe(true);
  const solver = e.next();
  expect(solver.execution!.binding.model).toBe('critic');
  expect(solver.execution!.request.prompt).toContain('single independent pass');
  e.settle(solver.execution!, advice);
  const after = e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: unit.unit.workUnitId });
  expect(after.unit).toMatchObject({ state: 'RETURNED', callsAllocated: 1, checks: [] });
  expect(after.allowedActions.handoff).toBe(false);
  const parent = e.next();
  expect(parent.execution?.binding.model).toBe('commander');
  expect(parent.execution?.request.prompt).toContain(input.question);
  expect(parent.execution?.request.prompt).toContain('Validate the boundary');
  const { reasoningReport: _report, ...reply } = advice;
  e.settle(parent.execution!, reply);
  expect(e.engine.userGet({ taskId: e.taskId })!.run?.reason).toBe('DELIVERED');
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
});

it('requires a consumer call and delivers a single-pass follow-up in exactly two authorized calls', () => {
  const e = setup(true, false, true);
  const { reasoningReport: _report, ...reply } = advice;
  e.settle(e.next().execution!, reply);
  const input = {
    ...modernRequest(e),
    modelEntryId: 'reasoner',
    execution: { kind: 'SINGLE', returnToConsumer: true },
    maxCalls: 1,
  };
  expect(() => e.engine.userReasoningStart({ ...input, runPolicy: { maxSteps: 1 } })).toThrow(
    'Reserve one solver call and the consumer response',
  );
  expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(0);
  const work = e.engine.userReasoningStart({ ...input, runPolicy: { maxSteps: 2 } });
  const next = () =>
    e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: input.expectedOwnerEpoch,
      runId: work.unit.sourceRunId,
    });
  const solver = next();
  expect(solver.execution!.binding.model).toBe('reasoner');
  e.settle(solver.execution!, {
    ...reply,
    kind: 'progress',
    message: 'Missing a boundary condition.',
  });
  const response = next();
  expect(response.execution!.binding.model).toBe('worker');
  expect(response.execution!.request.prompt).toContain('Missing a boundary condition.');
  e.settle(response.execution!, reply);
  expect(e.engine.userGet({ taskId: e.taskId })!.run).toMatchObject({
    state: 'STOPPED',
    reason: 'DELIVERED',
    stepsAllocated: 2,
  });
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
});

it('releases only the requesting worker after a single-pass report', () => {
  const e = setup();
  e.spawn('a');
  e.spawn('b');
  const input = modernRequest(e);
  const consumer = e.engine
    .userCluster({ taskId: e.taskId })
    .scopes.find((s) => s.id === 'a')!.reasoningConsumer!;
  e.engine.userReasoningStart({ ...input, consumer, execution: { kind: 'SINGLE' }, maxCalls: 1 });
  e.settle(e.next().execution!, advice);
  expect(e.childNext('a').execution!.request.prompt).toContain(input.question);
  expect(e.childNext('b').execution!.request.prompt).not.toContain(input.question);
});

it.each([false, true])(
  'chooses another model for automatic discussion unless the pool is a singleton (%s)',
  (one) => {
    const e = setup(true, false, false, one);
    modernRequest(e, 'AUTO');
    const first = e.next();
    const packet = JSON.parse(
      first
        .execution!.request.prompt.split('\nBEGIN_TASK_PACKET\n')[1]
        .split('\nEND_TASK_PACKET')[0],
    );
    e.settle(first.execution!, {
      version: 1,
      kind: 'request_reasoning',
      message: 'Check the boundary.',
      frontier: { summary: 'Check the boundary', nextSteps: [], unresolved: ['equality'] },
      requestReasoning: {
        question: 'Is the equality valid?',
        reason: 'The endpoint matters.',
        premiseVersion: packet.dialogueRequest.consumer.premiseVersion,
        dialogue: {
          purpose: 'DIAGNOSE',
          dependsOnResult: true,
          intent: {
            purpose: 'DIAGNOSE',
            stageGoal: 'EVALUATION',
            subject: 'The boundary',
            deliverable: 'An interval',
            requirements: ['Check endpoint'],
          },
          alternatives: ['Include endpoint', 'Exclude endpoint'],
        },
      },
    });
    const started = e.engine.userReasoningList({ taskId: e.taskId }).units[0]!;
    expect(started.origin).toBe('AUTO');
    expect(started.dialogue!.slots.A.modelBinding.model).toBe('reasoner');
    expect(started.dialogue!.slots.B.modelBinding.model).toBe(one ? 'reasoner' : 'critic');
    expect(started.budgetMicroUsd).toBeGreaterThanOrEqual(4);
  },
);

it.each([false, true])(
  'prefers distinct seats while honoring an explicit matching pair (%s)',
  (same) => {
    const e = setup();
    const result = e.engine.userReasoningStart({
      ...modernRequest(e),
      execution: {
        kind: 'BILATERAL_DIALOGUE',
        ...(same ? { a: { modelEntryId: 'critic' }, b: { modelEntryId: 'critic' } } : {}),
      },
    });
    const { A, B } = result.unit.dialogue!.slots;
    expect(A.modelBinding.model).toBe(same ? 'critic' : 'reasoner');
    expect(B.modelBinding.model).toBe('critic');
  },
);

it('manual reasoning on a resource task resolves the frozen reasoning pool without repeating connection configuration', () => {
  const e = setup(),
    current = e.engine.userGet({ taskId: e.taskId })!;
  const unit = e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run!.id,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    question: 'Check the local mathematical premise.',
    modelEntryId: 'reasoner',
    maxCalls: 1,
  });
  expect(unit.unit.slot.modelBinding.model).toBe('reasoner');
  expect(unit.unit.consumer?.scopeId).toBe('root');
  expect(e.next().execution?.binding.model).toBe('reasoner');
});

it.each([32_768, 262_144, 1_000_000])(
  'uses the scoped solver window of %i with room for output',
  (capacity) => {
    const e = setup(true, false, false, false, capacity);
    e.spawn('a');
    const { engine, taskId } = e;
    const current = engine.userGet({ taskId })!;
    const ref = { taskId, workUnitId: randomUUID() };
    const consumer = engine
      .userCluster({ taskId })
      .scopes.find((s) => s.id === 'a')!.reasoningConsumer!;
    engine.userReasoningStart({
      ...ref,
      consumer,
      expectedRevision: current.view.task.revision,
      expectedRunId: current.run!.id,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      question: 'Check a scoped mathematical premise.',
      modelEntryId: 'reasoner',
      maxCalls: 18,
    });
    const answers = Array.from(
      { length: capacity === 1_000_000 ? 15 : 6 },
      (_, i) => '第' + i + '项' + '原'.repeat(6000),
    );
    for (const message of answers) {
      e.settle(e.next().execution!, {
        version: 1,
        kind: 'needs_input',
        message: 'Supply the next premise.',
        frontier: { summary: 'Additional premise needed', nextSteps: [], unresolved: [] },
      });
      const { unit } = engine.userReasoningGet(ref);
      engine.userReasoningControl({
        ...ref,
        action: 'ANSWER',
        message,
        messageId: randomUUID(),
        expectedRevision: unit.revision,
        expectedEpoch: unit.epoch,
      });
    }
    const next = e.next();
    const { prompt, maxOutputTokens } = next.execution!.request;
    expect(Buffer.byteLength(prompt) + maxOutputTokens).toBeLessThanOrEqual(capacity);
    const packet = (text: string) =>
      JSON.parse(
        text
          .split('BEGIN_SCOPED_REASONING_PACKET\n')[1]!
          .split('\nEND_SCOPED_REASONING_PACKET')[0]!,
      ).reasoning;
    const frame = packet(prompt);
    expect(frame.userMessages.at(-1).text).toBe(answers.at(-1));
    expect(frame.consumer).toEqual(consumer);
    if (capacity > 100_000) {
      expect(Buffer.byteLength(prompt)).toBeGreaterThan(
        capacity === 1_000_000 ? 256 * 1024 : 96 * 1024,
      );
      expect(frame.localHistoryWindow).toBeUndefined();
      expect(frame.userMessages.map((m: { text: string }) => m.text)).toEqual(answers);
    } else {
      const old = frame.localHistoryWindow.inputs[0];
      expect(old.totalBytes).toBe(Buffer.byteLength(answers[0]!));
      const stored = JSON.parse(e.artifacts.read(next.turn!.contextArtifactHash).toString('utf8'));
      const retention = reasoningContextRetentionPolicy('user-context', stored);
      expect(retention?.edges).toContainEqual(
        expect.objectContaining({
          hash: old.artifactHash,
          format: 'opaque',
          path: 'localHistoryWindow.inputs[0].artifactHash',
        }),
      );
      e.settle(next.execution!, {
        version: 1,
        kind: 'recall',
        message: 'Read the initial source.',
        frontier: { summary: 'A gap remains', nextSteps: [], unresolved: [] },
        recallReasoningStages: [
          {
            stageId: old.stageId,
            expectedArtifactHash: old.artifactHash,
            offsetBytes: 0,
            maxBytes: 2048,
          },
        ],
      });
      const page = packet(e.next().execution!.request.prompt).localHistoryWindow.inputPages[0];
      expect(page.artifactHash).toBe(old.artifactHash);
      expect(page.nextOffsetBytes).toBe(Buffer.byteLength(page.content));
      expect(answers[0]!.startsWith(page.content)).toBe(true);
    }
  },
);

it.each(['root', 'a'] as const)(
  'legacy pool review uses one configured primary and returns only to %s',
  (scopeId) => {
    const e = setup();
    if (scopeId !== 'root') {
      e.spawn('a');
      e.spawn('b');
    }
    const before = e.engine.userGet({ taskId: e.taskId })!;
    const consumer =
      scopeId === 'root'
        ? undefined
        : e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === scopeId)!
            .reasoningConsumer!;
    const opened = e.engine.userReasoningStart({
      taskId: e.taskId,
      workUnitId: randomUUID(),
      expectedRevision: before.view.task.revision,
      expectedRunId: before.run!.id,
      expectedOwnerEpoch: before.view.task.ownerEpoch,
      ...(consumer ? { consumer } : {}),
      question: 'A private local lemma',
      maxCalls: 3,
      execution: {
        kind: 'SEQUENTIAL_REVIEW',
        solver: { modelEntryId: 'reasoner' },
        critic: { modelEntryId: 'critic' },
        synthesis: { modelEntryId: 'synthesis' },
        rounds: 1,
        reason: 'Bounded directed review.',
      },
    });
    const id = opened.unit.workUnitId;
    const result: WorkProposal = {
      ...advice,
      reasoningReport: {
        result: 'RESOLVED_IN_SCOPE',
        claims: [{ id: 'c', text: 'PRIVATE-MANUAL-LEMMA-RETURN' }],
        assumptions: ['Bounded domain'],
        unresolved: [],
      },
    };
    const turn = e.next();
    expect(turn.execution!.binding.model).toBe('reasoner');
    e.settle(turn.execution!, result);
    const unit = e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: id }).unit;
    expect(unit).toMatchObject({
      state: 'RETURNED',
      waitReason: null,
      checks: [],
      callsAllocated: 1,
    });
    expect(unit.executionState).toBeUndefined();
    expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toEqual(before.state.candidate);
    const handoff = {
      taskId: e.taskId,
      workUnitId: id,
      expectedRevision: unit.revision,
      expectedEpoch: unit.epoch,
      consumerTaskId: e.taskId,
      consumerScopeId: scopeId,
      reason: 'Return the exact checked report.',
    };
    expect(() =>
      e.engine.userReasoningHandoff({
        ...handoff,
        consumerScopeId: scopeId === 'root' ? 'b' : 'root',
      }),
    ).toThrow('original consumer');
    const returned = e.engine.userReasoningHandoff(handoff);
    e.engine.userReasoningAdopt({
      taskId: e.taskId,
      handoffId: returned.handoffs[0]!.id,
      expectedRevision: returned.view.task.revision,
      decision: 'INCLUDE',
      reason: 'Use the checked scoped claim.',
    });
    expect(e.engine.userGet({ taskId: e.taskId })!.state.frontier).toEqual(before.state.frontier);
    const next = scopeId === 'root' ? e.next() : e.childNext(scopeId);
    expect(next.execution!.request.prompt).toContain('PRIVATE-MANUAL-LEMMA-RETURN');
    expect(next.execution!.request.prompt).toContain('reasoningHandoffs');
    if (scopeId !== 'root') {
      expect(
        e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === scopeId)!
          .reasoningWait,
      ).toBeUndefined();
      expect(e.childNext('b').execution!.request.prompt).not.toContain(
        'PRIVATE-MANUAL-LEMMA-RETURN',
      );
    }
  },
);

it('legacy review enforces the primary model pool and ignores unused reviewer choices', () => {
  const e = setup(),
    current = e.engine.userGet({ taskId: e.taskId })!;
  const input = {
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run!.id,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    question: 'Bound the stages',
    maxCalls: 3,
    execution: {
      kind: 'SEQUENTIAL_REVIEW',
      solver: { modelEntryId: 'reasoner' },
      critic: { modelEntryId: 'commander' },
      synthesis: { reuse: 'SOLVER' },
      rounds: 1,
      reason: 'Exact pool-only selection.',
    },
  };
  const routes = e.store.listRecords('resource-route');
  expect(() =>
    e.engine.userReasoningStart({
      ...input,
      execution: { ...input.execution, solver: { modelEntryId: 'commander' } },
    }),
  ).toThrow('LOCKED_MODEL_UNAVAILABLE');
  expect(e.store.listRecords('resource-route')).toEqual(routes);
  const started = e.engine.userReasoningStart(input);
  expect(started.unit.executionPlan).toBeUndefined();
  expect(e.next().execution?.binding.model).toBe('reasoner');
  expect(e.engine.userReasoningList({ taskId: e.taskId }).total).toBe(1);
});

it('puts the recalled JPEG into an authorized native reasoning seat’s outbound request without exposing it to the other opening', () => {
  const e = setup(true, true);
  addDialogueImage(e);
  const current = e.engine.userGet({ taskId: e.taskId })!;
  e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    expectedRunId: current.run!.id,
    question: '比较两种图像解释。',
    maxCalls: 10,
    execution: {
      kind: 'BILATERAL_DIALOGUE',
      maxDiscussionRounds: 2,
      a: { modelEntryId: 'reasoner' },
      b: { modelEntryId: 'critic' },
    },
  });
  const route = e.next();
  e.settle(route.execution!, replayRouting('EXPLORE') as unknown as WorkProposal);
  const a = e.next(),
    packet = JSON.parse(a.execution!.request.prompt.split('\n').at(-1)!);
  const original = packet.history.entries.find(
    (entry: { mediaType?: string }) => entry.mediaType === 'image/jpeg',
  );
  expect(original?.id).toBeTruthy();
  const recall = {
    recall: {
      kind: 'source',
      id: original.id,
      expectedArtifactHash: original.artifactHash,
      offsetBytes: 0,
      maxBytes: 8192,
    },
  };
  e.settle(a.execution!, recall as unknown as WorkProposal);
  const projected = e.next();
  expect(projected.execution!.binding.adapterProfile).toBe('native-client-tools-v1');
  expect(projected.execution!.request.images?.[0]?.data).toBe(fixtureJpeg);
  const wire = buildRequest(projected.execution!.config, projected.execution!.request);
  expect(canonicalJson(wire)).toContain('data:image/jpeg;base64,' + fixtureJpeg);
  expect(projected.execution!.request.prompt).not.toContain(fixtureJpeg);
  const speech = replaySpeech(
    JSON.parse(projected.execution!.request.prompt.split('\n').at(-1)!),
    'A 的独立视觉判断。',
  );
  e.settle(projected.execution!, speech as unknown as WorkProposal);
  const b = e.next();
  expect(b.turn?.reasoning?.dialogue?.seat).toBe('B');
  expect(b.execution!.request.images).toBeUndefined();
  expect(b.execution!.request.prompt).not.toContain('A 的独立视觉判断');
  e.settle(b.execution!, recall as unknown as WorkProposal);
  const fallback = e.next();
  expect(fallback.execution!.request.images).toBeUndefined();
  expect(fallback.execution!.request.prompt).toContain('VISION_REQUIRED');
});

function checkedWorkerHandoff() {
  const e = setup();
  e.spawn('a');
  e.spawn('b');
  const current = e.engine.userGet({ taskId: e.taskId })!;
  const consumer = e.engine
    .userCluster({ taskId: e.taskId })
    .scopes.find((s) => s.id === 'a')!.reasoningConsumer!;
  const started = e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run!.id,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    consumer,
    modelEntryId: 'reasoner',
    question: 'Check only scope A.',
    maxCalls: 1,
  });
  e.settle(e.next().execution!, advice);
  const unit = e.engine.userReasoningGet({
    taskId: e.taskId,
    workUnitId: started.unit.workUnitId,
  }).unit;
  expect(unit.checks).toEqual([]);
  const returned = e.engine.userReasoningHandoff({
    taskId: e.taskId,
    workUnitId: unit.workUnitId,
    expectedRevision: unit.revision,
    expectedEpoch: unit.epoch,
    consumerTaskId: e.taskId,
    consumerScopeId: 'a',
    reason: 'Return unresolved evidence to its original scope.',
  });
  return { ...e, returned };
}

it.each(['RETAIN', 'REJECT'] as const)(
  'manual worker %s releases only that consumer and preserves its disposition',
  (decision) => {
    const e = checkedWorkerHandoff();
    e.engine.userReasoningAdopt({
      taskId: e.taskId,
      handoffId: e.returned.handoffs[0]!.id,
      expectedRevision: e.returned.view.task.revision,
      decision,
      reason: 'Do not promote the unproved claim.',
    });
    const next = e.childNext('a');
    const packet = JSON.parse(
      next
        .execution!.request.prompt.split('\nBEGIN_CLUSTER_PACKET\n')[1]
        .split('\nEND_CLUSTER_PACKET')[0],
    );
    expect(packet.reasoningHandoffs[0]).toMatchObject({
      decision,
      workUnitId: e.returned.unit.workUnitId,
    });
    expect(e.childNext('b').execution!.request.prompt).not.toContain(e.returned.handoffs[0]!.id);
    expect(e.engine.userGet({ taskId: e.taskId })!.state.candidate).toBeNull();
  },
);

it('manual worker handoff cannot be adopted after its consumer epoch changes and remains readable in history', () => {
  const e = checkedWorkerHandoff(),
    c = e.engine.userCluster({ taskId: e.taskId });
  e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: e.returned.view.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: c.plan!.revision,
    action: { kind: 'interrupt', target: 'a', reason: 'The local premise must be revised.' },
  });
  expect(() =>
    e.engine.userReasoningAdopt({
      taskId: e.taskId,
      handoffId: e.returned.handoffs[0]!.id,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      decision: 'INCLUDE',
      reason: 'Invalid stale adoption attempt.',
    }),
  ).toThrow('source or authority');
  const history = e.engine.userReasoningGet({
    taskId: e.taskId,
    workUnitId: e.returned.unit.workUnitId,
  });
  expect(history.handoffs[0]!.freshness).toBe('STALE');
  expect(e.artifacts.read(history.handoffs[0]!.reportArtifactHash).length).toBeGreaterThan(0);
  expect(history.adoptions).toEqual([]);
  expect(e.childNext('b').execution!.request.prompt).not.toContain(history.handoffs[0]!.id);
});

function beginBilateralScopeFixture(rounds = 4) {
  const e = setup();
  e.spawn('a');
  e.spawn('b');
  const current = e.engine.userGet({ taskId: e.taskId })!;
  const consumer = e.engine
    .userCluster({ taskId: e.taskId })
    .scopes.find((scope) => scope.id === 'a')!.reasoningConsumer!;
  const started = e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run!.id,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    consumer,
    question: 'Compare the plausible explanations for the private work package premise.',
    maxCalls: 1 + 4 * rounds,
    execution: {
      kind: 'BILATERAL_DIALOGUE',
      maxDiscussionRounds: rounds,
      purpose: 'EXPLORE',
      a: { modelEntryId: 'reasoner' },
      b: { modelEntryId: 'critic' },
    },
  });
  const unit = () =>
    e.engine.userReasoningGet({
      taskId: e.taskId,
      workUnitId: started.unit.workUnitId,
    }).unit;
  const routing = e.next();
  expect(routing.execution!.binding.model).toBe('commander');
  expect(routing.execution!.request.prompt).toContain('private-a-fact');
  expect(routing.execution!.request.prompt).not.toContain('private-b-fact');
  e.settle(routing.execution!, replayRouting('EXPLORE') as unknown as WorkProposal);
  return { ...e, unit };
}

it.each(['source-current', 'permission-changed', 'revoked-before-dispatch'] as const)(
  'settles the scoped parent against the issued originals and their current permission (%s)',
  (mode) => {
    const e = beginBilateralScopeFixture(1);
    const prior = e.next();
    e.release(prior.execution!);
    const old = e.unit();
    const inputId = randomUUID();
    const text = 'A 工作包只记录夜间窗口。'.repeat(560) + '右边界为开区间。';
    e.engine.userReasoningControl({
      taskId: e.taskId,
      workUnitId: old.workUnitId,
      action: 'ANSWER',
      messageId: inputId,
      message: text,
      expectedRevision: old.revision,
      expectedEpoch: old.epoch,
      expectedAnswerDelivery: 'CONSUMER_UNREVIEWED',
    });
    e.settle(prior.execution!, {
      version: 1,
      kind: 'candidate',
      message: '旧说法。',
      frontier: { summary: '旧前提。', nextSteps: [], unresolved: [] },
    });
    const owner = e.childNext('a');
    expect(owner.turn?.dialogueReportWorkUnitId).toBe(old.workUnitId);
    const shown = contextParts({ prompt: owner.execution!.request.prompt }).packet
      .dialogueReports[0];
    expect(shown.page.unreadInputIds).toEqual([inputId]);
    const sibling = e.childNext('b');
    expect(sibling.turn?.dialogueReportWorkUnitId).toBeUndefined();
    expect(sibling.execution!.request.prompt).not.toContain('A 工作包只记录夜间窗口');
    const limitation = '已见夜间采样节选，其余时段和右边界仍待核对。';
    const response: WorkProposal = {
      version: 1,
      kind: 'candidate',
      message: limitation,
      frontier: { summary: '限于已见时段。', nextSteps: [], unresolved: [] },
      dialogueUse: {
        workUnitId: old.workUnitId,
        reportArtifactHash: shown.reportArtifactHash,
        decision: 'QUALIFIED',
        refs: [],
        reason: '候选按节选约束。',
        unreviewedInputIds: [inputId],
        partialInputIds: [inputId],
        partialInputNote: limitation,
      },
    };
    if (mode === 'revoked-before-dispatch') {
      setToolRuleLayer(e.store, e.taskId, {
        scope: 'TASK',
        expectedRevision: 0,
        text: 'deny project.read path samples.txt',
      });
      e.release(owner.execution!);
      expect(
        e.engine.view(e.taskId).operations.find((o) => o.id === owner.execution!.operationId),
      ).toMatchObject({ status: 'CANCELLED', actualCost: 0 });
      expect(
        e.engine.view(e.taskId).operations.find((o) => o.id === sibling.execution!.operationId)
          ?.status,
      ).toBe('ADMITTED');
      const scope = e.engine.userCluster({ taskId: e.taskId }).scopes.find((s) => s.id === 'a')!;
      expect(scope).toMatchObject({
        state: 'READY',
        reason: 'REASONING_SOURCE_CHANGED',
        turnsYieldedBeforeRelease: 1,
      });
      expect(e.unit().dialogue?.directed?.consumerInputRead?.inputs[0]?.ranges).toEqual([]);
      return;
    }
    e.release(owner.execution!);
    if (mode === 'permission-changed')
      setToolRuleLayer(e.store, e.taskId, {
        scope: 'TASK',
        expectedRevision: 0,
        text: 'deny project.read path samples.txt',
      });
    e.settle(owner.execution!, response);
    const scope = e.engine
      .clusterObserve({ taskId: e.taskId, operationId: owner.execution!.operationId })
      .scopes.find((s) => s.id === 'a')!;
    if (mode === 'source-current') {
      expect(scope.state).toBe('CANDIDATE');
      expect(e.unit().dialogue?.deliveredTurnId).toBe(owner.turn!.id);
      expect(e.unit().dialogue?.directed?.use?.partialInputNote).toBe(limitation);
    } else {
      expect(scope).toMatchObject({
        state: 'READY',
        reason: 'REASONING_SOURCE_CHANGED',
        candidate: null,
      });
      expect(e.unit().state).toBe('STALE');
      expect(e.unit().dialogue?.deliveredTurnId).toBeUndefined();
      expect(e.unit().dialogue?.directed?.consumerInputRead?.inputs[0]?.ranges).toEqual([]);
    }
  },
);

it('runs a frozen bilateral review in the original Ultra package and returns only to that package', () => {
  const e = beginBilateralScopeFixture();
  expect(e.childNext('a').execution).toBeNull();
  const sibling = e.childNext('b');
  expect(sibling.execution).not.toBeNull();
  expect(sibling.execution!.request.prompt).not.toContain('private-a-fact');
  e.settle(sibling.execution!, {
    version: 1,
    kind: 'progress',
    message: 'The sibling completed independent preparatory work.',
    frontier: { summary: 'Sibling work is local.', nextSteps: [], unresolved: [] },
  });
  e.engine.clusterObserve({ taskId: e.taskId, operationId: sibling.execution!.operationId });

  for (let round = 0; round < 4; round++) {
    for (const [position, seat] of (['A', 'B', 'A', 'B'] as const).entries()) {
      const issued = e.next();
      expect(issued.turn?.reasoning?.dialogue).toMatchObject({ position: position + 1, seat });
      expect(issued.turn?.reasoning?.consumer?.scopeId).toBe('a');
      const prompt = issued.execution!.request.prompt;
      expect(prompt).toContain('private-a-fact');
      expect(prompt).not.toContain('private-b-fact');
      const p = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
      e.settle(
        issued.execution!,
        replaySpeech(
          p,
          seat + ' proposes a conditionally feasible local route.',
          [],
          4,
        ) as unknown as WorkProposal,
      );
    }
  }
  const unit = e.unit();
  expect(unit.dialogue?.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { stage: { state: 'READY', proposal: { actionKind: 'COMPARE' } } },
  });
  const resumed = e.childNext('a');
  expect(resumed.execution!.request.prompt).toContain(
    'proposes a conditionally feasible local route',
  );
  expect(resumed.execution!.request.prompt).not.toContain('private-b-fact');
  const siblingResumed = e.childNext('b');
  expect(siblingResumed.execution?.request.prompt ?? '').not.toContain(
    'proposes a conditionally feasible local route',
  );
});

it('returns a qualified report to the owning Ultra scope when the last round introduces an objection', () => {
  const e = beginBilateralScopeFixture();
  for (let i = 0; i < 16; i++) {
    const issued = e.next(),
      prompt = issued.execution!.request.prompt;
    const p = JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2));
    const reply = replaySpeech(p, 'Shared constraints affect scope selection.', [], 4);
    if (i === 15)
      reply.points.push({
        id: 'urgent',
        kind: 'objection',
        target: p.claims.find((c: { seat: string }) => c.seat === 'A').ref,
        challenge: {
          requirement: 'q1',
          method: 'SOURCE',
          sources: ['scope-packet-a'],
          probe: 'Compare simultaneous jobs with the disclosed capacity.',
          observed: 'The resource has one shared slot.',
          consequence: 'Overlapping these jobs exceeds capacity.',
        },
        text: 'A shared resource invalidates the proposed overlap.',
        addresses: ['q1'],
        basis: '原件',
        sources: ['scope-packet-a'],
        conditions: [],
      });
    e.settle(issued.execution!, reply as unknown as WorkProposal);
  }
  expect(e.unit().dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'ROUND_LIMIT',
      stage: { state: 'UNCONFIRMED' },
      unresolved: expect.arrayContaining(['A shared resource invalidates the proposed overlap.']),
    },
  });
  expect(e.unit().dialogue?.reportArtifactHash).toBeTruthy();
  expect(e.childNext('a').execution!.request.prompt).toContain('ROUND_LIMIT');
  expect(e.childNext('b').execution).not.toBeNull();
});
