import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { WorkProposal, UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import type { ClusterAction, ClusterNextResult } from '../packages/contracts/src/cluster.js';
import { estimateReservation } from '../packages/providers/src/billing.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-reasoning-stage-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(
  profile: 'SINGLE' | 'PAIRED' | 'DELEGATED' | 'ULTRA' = 'SINGLE',
  budget = 500,
  steps = 24,
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-stage-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  envs.push({ directory, store });
  function model(id: string, provider: 'openai' | 'anthropic' | 'google', fee: number) {
    store.putRecord('connection', id, {
      id,
      label: 'Offline ' + id,
      provider,
      model: 'offline-' + id,
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
    const z = { numerator: 0, denominator: 1 };
    return {
      connectionId: id,
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: {
        id: 'price-' + id,
        revision: 1,
        provider,
        model: 'offline-' + id,
        usageProfile: {
          openai: 'openai-responses-text-v1',
          anthropic: 'anthropic-messages-text-v1',
          google: 'google-generate-content-text-v1',
        }[provider],
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: { input: z, output: z, cachedInput: z, cacheWriteShort: z, cacheWriteLong: z },
        fixedRequestMicroUsd: fee,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 1000,
        provenance: {
          kind: 'user-configured',
          reference: 'Synthetic source Engine fixture only, no SDK/API billing',
        },
      },
    };
  }
  const root = model('root', 'openai', 10),
    solver = model('solver', 'google', 11),
    critic = model('critic', 'anthropic', 13),
    synthesis = model('synthesis', 'openai', 17);
  engine.userCreate(taskId, {
    ...root,
    mode: 'research',
    goal: 'Preserve the root while a local argument is reviewed and synthesized.',
    hardConstraints: [{ id: 'truth', text: 'No role is an independent proof checker.' }],
    acceptanceCriteria: [{ id: 'complete', text: 'Deliver the root result.' }],
    budgetMicroUsd: budget,
  });
  if (profile === 'PAIRED')
    engine.userCollaborationConfigure({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      reviewer: root,
      rounds: 1,
      reason: 'Keep this exact root pair while local roles work.',
    });
  if (profile === 'ULTRA' || profile === 'DELEGATED')
    engine.userClusterConfigure({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      strategy: profile,
      roles: [
        {
          id: 'worker',
          label: 'Retained root worker',
          model: root,
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxTurnsPerScope: 8,
      providerConcurrency: { openai: 1, anthropic: 1, google: 1 },
      protectedRootTurns: 1,
      reason: 'Existing root cluster; local reasoning must not reconfigure it.',
    });
  engine.userStart({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    maxSteps: steps,
  });
  return {
    directory,
    store,
    artifacts,
    engine,
    taskId,
    root,
    solver,
    critic,
    synthesis,
    unitId: randomUUID(),
  };
}
type Env = ReturnType<typeof setup>;
const user = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
const unit = (e: Env) => e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: e.unitId });
function start(e: Env, rounds = 1, extra: Record<string, unknown> = {}) {
  const u = user(e);
  return e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.view.task.revision,
    expectedRunId: u.run!.id,
    expectedOwnerEpoch: u.view.task.ownerEpoch,
    question: 'Review a concrete local derivation and preserve justified minority routes.',
    maxCalls: 16,
    execution: {
      kind: 'SEQUENTIAL_REVIEW',
      solver: e.solver,
      critic: e.critic,
      synthesis: e.synthesis,
      rounds,
      reason: 'Explicitly selected local recipients for this one work unit.',
    },
    ...extra,
  });
}
function next(e: Env) {
  const u = user(e);
  return e.engine.userNextTurn({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: u.view.task.ownerEpoch,
    runId: u.run!.id,
  });
}
function proposal(
  kind: WorkProposal['kind'] = 'progress',
  extra: Record<string, unknown> = {},
): WorkProposal {
  return {
    version: 1,
    kind,
    message: 'Explicit offline public stage ' + kind,
    frontier: {
      summary: 'A bounded local stage.',
      nextSteps: [],
      unresolved: ['User judgement remains.'],
    },
    ...extra,
  } as WorkProposal;
}
function candidate(extra: Record<string, unknown> = {}): WorkProposal {
  return proposal('candidate', {
    reasoningReport: {
      result: 'RESOLVED_IN_SCOPE',
      claims: [{ id: 'claim', text: 'The finite case follows under the stated premise.' }],
      assumptions: ['The object is finite.'],
      unresolved: [],
    },
    ...extra,
  });
}
function output(e: Env) {
  const s = unit(e).unit.executionState!;
  if (s.phase === 'SOLVE') return candidate();
  if (s.phase === 'CRITIQUE')
    return proposal('review', {
      review: {
        candidateTurnId: s.actorCandidateRef!.turnId,
        candidateArtifactHash: s.actorCandidateRef!.artifactHash,
        findings: [
          { id: 'premise', kind: 'QUESTION', message: 'Keep the finiteness premise explicit.' },
        ],
      },
    });
  return candidate({
    reviewResponse: {
      reviewArtifactHash: s.critiqueRef!.artifactHash,
      responses: [
        {
          id: 'premise',
          disposition: 'RETAIN',
          reason: 'The original candidate already stated the premise; keep it explicit.',
        },
      ],
    },
  });
}
function release(e: Env, n: UserNextTurnResult | ClusterNextResult) {
  return e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: user(e).view.task.ownerEpoch,
    operationId: n.execution!.operationId,
  });
}
function settle(
  e: Env,
  n: UserNextTurnResult | ClusterNextResult,
  body: WorkProposal,
  unknown = false,
) {
  const ex = n.execution!,
    a = e.artifacts.put(canonicalJson(body)),
    stream = e.artifacts.put('Source Engine synthetic ModelResultFacts only; no SDK or network.');
  return e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: user(e).view.task.ownerEpoch,
      operationId: ex.operationId,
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
      billing: unknown
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'USAGE_MISSING',
            profileHash: ex.priceProfileHash,
          }
        : {
            status: 'KNOWN',
            costMicroUsd: ex.priceProfile.fixedRequestMicroUsd,
            source: 'reported-usage-price-estimate',
            profileHash: estimateReservation(ex.priceProfile).profileHash,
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
    },
  );
}
function step(e: Env, body?: WorkProposal) {
  const b = body ?? output(e),
    n = next(e);
  expect(n.turn).not.toBeNull();
  release(e, n);
  settle(e, n, b);
  return n;
}
function packet(e: Env, n: UserNextTurnResult) {
  const ctx = JSON.parse(e.artifacts.read(n.turn!.contextArtifactHash).toString('utf8'));
  return JSON.parse(ctx.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0]);
}
function finish(e: Env) {
  while (unit(e).unit.executionState!.phase !== 'COMPLETE') step(e);
  return unit(e);
}
function check(e: Env) {
  const u = unit(e).unit;
  return e.engine.userReasoningCheck({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    candidateTurnId: u.candidate!.turnId,
    candidateArtifactHash: u.candidate!.artifactHash,
    status: 'PASS',
    reason: 'Explicit user judgement, not an automated proof.',
  });
}
function handoff(e: Env) {
  const u = unit(e).unit;
  return e.engine.userReasoningHandoff({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    consumerTaskId: e.taskId,
    reason: 'Return the exact local synthesis to this root.',
  });
}
function control(e: Env, action: 'PAUSE' | 'RESUME' | 'CANCEL') {
  const u = unit(e).unit;
  return e.engine.userReasoningControl({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    action,
  });
}
function cluster(e: Env) {
  return e.engine.userCluster({ taskId: e.taskId });
}
function action(e: Env, a: ClusterAction) {
  const c = cluster(e);
  return e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: user(e).view.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: c.plan!.revision,
    action: a,
  });
}
function spawn(e: Env) {
  action(e, {
    kind: 'spawn',
    scopeId: 'worker-a',
    roleId: 'worker',
    packet: {
      goal: 'Keep working independently.',
      criterionIds: ['complete'],
      acceptance: ['Return scoped evidence.'],
      facts: [],
      obligations: [],
      artifactHashes: [],
    },
    dependencies: [],
  });
}
function worker(e: Env) {
  const c = cluster(e),
    s = c.scopes[0]!;
  return e.engine.clusterNext({
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: user(e).view.task.ownerEpoch,
    scopeId: s.id,
    scopeEpoch: s.epoch,
  });
}

describe('R3 local sequential review and shared cluster admission', () => {
  it.each(['SINGLE', 'PAIRED', 'DELEGATED', 'ULTRA'] as const)(
    'preserves the %s root while freezing three actual model slots',
    (profile) => {
      const e = setup(profile),
        before = user(e),
        rootPlan = profile === 'DELEGATED' || profile === 'ULTRA' ? cluster(e).plan : null;
      start(e);
      const names: string[] = [];
      for (let i = 0; i < 3; i++) {
        const n = step(e);
        names.push(n.execution!.binding.model);
        expect(n.turn!.reasoning!.execution).toBeDefined();
        expect(n.turn!.collaboration).toBeUndefined();
      }
      expect(names).toEqual(['offline-solver', 'offline-critic', 'offline-synthesis']);
      expect(unit(e).unit).toMatchObject({
        state: 'WAITING',
        waitReason: 'CHECK',
        executionState: { phase: 'COMPLETE' },
      });
      expect(unit(e).unit.checks).toEqual([]);
      const after = user(e);
      expect(after.root.modelBinding).toEqual(before.root.modelBinding);
      expect(after.state.candidate).toEqual(before.state.candidate);
      expect(after.state.frontier).toEqual(before.state.frontier);
      expect(after.collaboration?.state).toEqual(before.collaboration?.state);
      expect(after.view.task.contractVersion).toBe(before.view.task.contractVersion);
      expect(after.view.task.ownerEpoch).toBe(before.view.task.ownerEpoch);
      if (rootPlan) expect(cluster(e).plan).toEqual(rootPlan);
      expect(unit(e).usage.spent).toBe(41);
      check(e);
      handoff(e);
    },
  );
  it.each([1, 2, 3, 4])(
    'executes exactly 1+2r mandatory stages for r=%i and preserves initial candidate exposure',
    (rounds) => {
      const e = setup();
      start(e, rounds);
      const n = step(e),
        initial = n.turn!.id;
      while (unit(e).unit.executionState!.phase !== 'COMPLETE') {
        const cur = next(e),
          p = packet(e, cur);
        expect(p.reasoning.execution.initialCandidate.turnId).toBe(initial);
        const body = output(e);
        release(e, cur);
        settle(e, cur, body);
      }
      expect(unit(e).unit.callsAllocated).toBe(1 + 2 * rounds);
      expect(unit(e).usage.spent).toBe(11 + 30 * rounds);
      check(e);
      handoff(e);
    },
  );
  it('rejects an insufficient call cap before registering any unit or operation', () => {
    const e = setup(),
      before = user(e);
    expect(() => start(e, 4, { maxCalls: 8 })).toThrow('every critic/synthesis');
    expect(e.engine.userReasoningList({ taskId: e.taskId }).units).toEqual([]);
    expect(user(e).view.operations).toEqual(before.view.operations);
  });
  it('protects all remaining role prices and root continuation at the exact microUSD boundary', () => {
    const low = setup('SINGLE', 50);
    start(low);
    expect(next(low).turn).toBeNull();
    expect(unit(low).unit.waitReason).toBe('BUDGET');
    expect(user(low).view.budget.reserved).toBe(0);
    const exact = setup('SINGLE', 51);
    start(exact);
    finish(exact);
    expect(user(exact).view.budget).toMatchObject({ spent: 41, reserved: 0, available: 10 });
    check(exact);
    handoff(exact);
    const e = setup('SINGLE', 62);
    start(e);
    step(e, proposal('progress'));
    step(e, proposal('progress'));
    expect(next(e).turn).toBeNull();
    expect(unit(e).unit).toMatchObject({ state: 'WAITING', waitReason: 'BUDGET' });
    expect(user(e).view.budget.spent).toBe(22);
  });
  it('refuses a critique for another candidate and never advances to synthesis', () => {
    const e = setup();
    start(e);
    step(e);
    const bad = output(e);
    bad.review!.candidateArtifactHash = 'f'.repeat(64);
    step(e, bad);
    expect(unit(e).unit).toMatchObject({
      state: 'FAILED',
      reason: 'REASONING_STAGE_INVALID',
      executionState: { phase: 'CRITIQUE' },
    });
    expect(unit(e).unit.candidate).toBeNull();
  });
  it('refuses a synthesis omitting directed findings without manufacturing a check', () => {
    const e = setup();
    start(e);
    step(e);
    step(e);
    const bad = output(e);
    bad.reviewResponse!.responses = [];
    step(e, bad);
    expect(unit(e).unit.state).toBe('FAILED');
    expect(unit(e).unit.checks).toEqual([]);
  });
  it('fences stale phase release and preserves intermediate source originals across pause', () => {
    const e = setup();
    start(e);
    step(e);
    const old = next(e);
    control(e, 'PAUSE');
    expect(release(e, old).released).toBe(false);
    control(e, 'RESUME');
    const fresh = next(e);
    expect(fresh.turn!.operationId).not.toBe(old.turn!.operationId);
    expect(fresh.turn!.reasoning!.execution!.phase).toBe('CRITIQUE');
    release(e, fresh);
    settle(e, fresh, output(e));
    step(e);
    check(e);
  });
  it('blocks check and handoff if a prior-round critique is missing from the accepted lineage', () => {
    const e = setup();
    start(e, 2);
    finish(e);
    const earlier = unit(e).stages.find(
      (s) => s.execution?.phase === 'CRITIQUE' && s.execution.round === 1,
    )!;
    unlinkSync(e.artifacts.pathFor(earlier.artifactHash!));
    expect(() => check(e)).toThrow();
    expect(control(e, 'CANCEL').unit.state).toBe('CANCELLED');
  });
  it('fails closed when an intermediate accepted stage registration is removed', () => {
    const e = setup();
    start(e, 2);
    finish(e);
    const middle = unit(e).stages.find(
      (s) => s.execution?.phase === 'CRITIQUE' && s.execution.round === 1,
    )!;
    e.store.db
      .prepare('DELETE FROM records WHERE kind = ? AND id = ?')
      .run('reasoning-stage', middle.id);
    expect(() => check(e)).toThrow();
  });
  it.each(['DELEGATED', 'ULTRA'] as const)(
    'uses the actual free provider during a %s root worker wait without consuming its inbox',
    (profile) => {
      const e = setup(profile);
      spawn(e);
      const w = worker(e);
      expect(w.execution!.binding.provider).toBe('openai');
      action(e, { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 });
      const waiting = cluster(e).plan!;
      start(e);
      const solver = step(e);
      expect(solver.execution!.binding.provider).toBe('google');
      step(e);
      expect(next(e).turn).toBeNull();
      expect(cluster(e).plan!.rootWaiting).toEqual(waiting.rootWaiting);
      expect(cluster(e).plan!.rootInboxCursor).toBe(waiting.rootInboxCursor);
      release(e, w);
      settle(e, w, proposal('candidate'));
      e.engine.clusterObserve({ taskId: e.taskId, operationId: w.execution!.operationId });
      step(e);
      check(e);
      handoff(e);
      expect(user(e).view.budget.spent).toBe(51);
      expect(cluster(e).plan!.rootWaiting).toEqual(waiting.rootWaiting);
    },
  );
  it('protects local future obligations from a worker and deducts an already admitted solver exactly once', () => {
    const low = setup('ULTRA', 70);
    spawn(low);
    start(low);
    const solver = next(low);
    expect(solver.turn).not.toBeNull();
    expect(cluster(low).protectedReasoningMicroUsd).toBe(30);
    expect(worker(low).execution).toBeNull();
    const exact = setup('ULTRA', 71);
    spawn(exact);
    start(exact);
    expect(next(exact).turn).not.toBeNull();
    expect(cluster(exact).protectedRootMicroUsd).toBe(50);
    expect(worker(exact).execution).not.toBeNull();
    expect(user(exact).view.budget).toMatchObject({ reserved: 21, available: 50 });
  });
  it('recalls the complete prior-round review JSON through the registered local-stage channel', () => {
    const e = setup();
    start(e, 2);
    step(e);
    step(e);
    step(e);
    const old = unit(e).stages.find((s) => s.execution?.phase === 'CRITIQUE')!;
    step(
      e,
      proposal('recall', {
        recallReasoningStages: [
          {
            stageId: old.id,
            expectedArtifactHash: old.artifactHash!,
            offsetBytes: 0,
            maxBytes: 16384,
          },
        ],
      }),
    );
    const nextTurn = next(e),
      ctx = packet(e, nextTurn).reasoning;
    expect(ctx.localStageRecallPages[0].complete).toBe(true);
    expect(JSON.parse(ctx.localStageRecallPages[0].content).review.findings[0].id).toBe('premise');
    const review = output(e);
    release(e, nextTurn);
    settle(e, nextTurn, review);
    step(e);
    check(e);
    handoff(e);
  });
  it('refuses a local recall at EOF in the actor rather than producing an invalid empty context page', () => {
    const e = setup();
    start(e);
    step(e);
    const old = unit(e).stages[0]!,
      length = e.artifacts.read(old.artifactHash!).length;
    step(
      e,
      proposal('recall', {
        recallReasoningStages: [
          {
            stageId: old.id,
            expectedArtifactHash: old.artifactHash!,
            offsetBytes: length,
            maxBytes: 32,
          },
        ],
      }),
    );
    expect(unit(e).unit).toMatchObject({ state: 'FAILED', reason: 'REASONING_PROTOCOL_ERROR' });
  });
  it('does not advance a current critique when native billing is unknown', () => {
    const e = setup();
    start(e);
    step(e);
    const n = next(e);
    release(e, n);
    settle(e, n, output(e), true);
    expect(unit(e).unit).toMatchObject({
      state: 'WAITING',
      waitReason: 'BUDGET',
      executionState: { phase: 'CRITIQUE' },
    });
    expect(user(e).view.budget.unknown).toBe(13);
    expect(next(e).turn).toBeNull();
  });
  it('supports explicit same-model roles, synthesis reuse and empty directed findings without calling them independent proof', () => {
    const e = setup();
    start(e, 1, {
      execution: {
        kind: 'SEQUENTIAL_REVIEW',
        solver: e.solver,
        critic: e.solver,
        synthesis: { reuse: 'SOLVER' },
        rounds: 1,
        reason: 'Explicit same-model roles, not heterogeneous evidence.',
      },
    });
    step(e);
    const s = unit(e).unit.executionState!;
    step(
      e,
      proposal('review', {
        review: {
          candidateTurnId: s.actorCandidateRef!.turnId,
          candidateArtifactHash: s.actorCandidateRef!.artifactHash,
          findings: [],
        },
      }),
    );
    step(
      e,
      candidate({
        reviewResponse: {
          reviewArtifactHash: unit(e).unit.executionState!.critiqueRef!.artifactHash,
          responses: [],
        },
      }),
    );
    expect(unit(e).usage.spent).toBe(33);
    expect(unit(e).unit.checks).toEqual([]);
    check(e);
  });
  it('blocks real worker admission on corrupted local-tail metadata while metadata queries and cancellation remain usable', () => {
    const e = setup('ULTRA');
    spawn(e);
    start(e, 2);
    const u = unit(e).unit;
    u.executionPlan!.rounds = 1;
    e.store.putRecord('reasoning-work-unit', e.unitId, u);
    e.store.putRecord('reasoning-execution-plan', u.executionPlan!.id, u.executionPlan!);
    expect(() => cluster(e)).not.toThrow();
    expect(() => worker(e)).toThrow('immutable source');
    expect(user(e).view.budget.reserved).toBe(0);
    expect(control(e, 'CANCEL').unit.state).toBe('CANCELLED');
  });
});
