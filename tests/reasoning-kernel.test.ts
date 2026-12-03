import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { WorkProposal, UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import type {
  ReasoningStage,
  UserReasoningView,
} from '../packages/contracts/src/reasoning-assist.js';
import {
  localReasoningHistory,
  localReasoningPages,
} from '../packages/kernel/src/reasoning-stages.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { executeProjectTool } from '../packages/projects/src/index.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-reasoning-kernel-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 300, steps = 16, project = false) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-kernel-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  envs.push({ directory, store });
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline only',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const model = {
    connectionId: 'model',
    connectionRevision: 1,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'price',
      revision: 1,
      provider: 'openai',
      model: 'offline-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        output: zero,
        cachedInput: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured',
        reference: 'Explicit offline kernel protocol fixture, no API or invoice',
      },
    },
  };
  if (project) {
    const file = artifacts.put('The graph is finite and connected.\n'),
      createdAt = new Date().toISOString();
    const manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'premise.txt', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
    engine.projectRegister({
      id: 'project',
      label: 'Immutable offline premise fixture',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
  }
  engine.userCreate(taskId, {
    ...model,
    mode: 'research',
    goal: 'Prove a bounded intermediate claim without losing the root task.',
    hardConstraints: [{ id: 'truth', text: 'Never invent a test, proof or permission.' }],
    budgetMicroUsd: budget,
    ...(project ? { projectSnapshotId: 'project' } : {}),
  });
  if (steps)
    engine.userStart({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      maxSteps: steps,
    });
  return { directory, store, artifacts, owner, engine, taskId, model, unitId: randomUUID() };
}
type Env = ReturnType<typeof setup>;
const user = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
const unit = (e: Env) => e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: e.unitId });
function start(e: Env, extra: Record<string, unknown> = {}) {
  const u = user(e);
  const input = {
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.view.task.revision,
    expectedRunId: u.run?.id ?? null,
    expectedOwnerEpoch: u.view.task.ownerEpoch,
    question: 'Is the proposed intermediate bound justified?',
    maxCalls: 8,
    ...extra,
  };
  return { input, value: e.engine.userReasoningStart(input) };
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
function control(e: Env, action: 'PAUSE' | 'RESUME' | 'CANCEL' | 'ANSWER', message?: string) {
  const u = unit(e).unit;
  return e.engine.userReasoningControl({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    action,
    ...(message ? { message } : {}),
  });
}
function proposal(
  kind: WorkProposal['kind'] = 'progress',
  extra: Record<string, unknown> = {},
): WorkProposal {
  return {
    version: 1,
    kind,
    message: 'Public, explicitly synthetic kernel result; not model performance evidence.',
    frontier: {
      summary: 'Local unresolved derivation.',
      nextSteps: ['Check the stated premise.'],
      unresolved: ['A check is required.'],
    },
    ...extra,
  } as WorkProposal;
}
function report(
  result: 'RESOLVED_IN_SCOPE' | 'PARTIAL' | 'NEEDS_DATA' | 'NO_GAIN' = 'RESOLVED_IN_SCOPE',
) {
  return proposal('candidate', {
    reasoningReport: {
      result,
      claims: [{ id: 'bound', text: 'The bound holds under the stated assumption.' }],
      assumptions: ['The finite graph is connected.'],
      unresolved: result === 'RESOLVED_IN_SCOPE' ? [] : ['A missing premise remains.'],
    },
  });
}
function release(e: Env, n: UserNextTurnResult) {
  return e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: user(e).view.task.ownerEpoch,
    operationId: n.turn!.operationId,
  });
}
function settle(e: Env, n: UserNextTurnResult, body: WorkProposal, unknown = false) {
  const execution = n.execution!,
    a = e.artifacts.put(canonicalJson(body)),
    s = e.artifacts.put('Offline synthetic ModelResultFacts, not an SDK/network execution.');
  return e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: user(e).view.task.ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: s.hash,
      candidateArtifactHash: a.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: a.hash,
      responseArtifactHash: a.hash,
      streamArtifactHash: s.hash,
      billing: unknown
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'USAGE_MISSING',
            profileHash: estimateReservation(execution.priceProfile).profileHash,
          }
        : {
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
    },
  );
}
function turn(e: Env, body: WorkProposal) {
  const n = next(e);
  expect(n.turn).not.toBeNull();
  release(e, n);
  settle(e, n, body);
  return n;
}
function check(e: Env, status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR' = 'PASS') {
  const u = unit(e).unit;
  return e.engine.userReasoningCheck({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    candidateTurnId: u.candidate!.turnId,
    candidateArtifactHash: u.candidate!.artifactHash,
    status,
    reason: 'Explicit independent user judgement, not an automated proof.',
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
    reason: 'Return the scoped conclusion to the source root.',
  });
}
function adopt(e: Env, decision: 'INCLUDE' | 'RETAIN' | 'REJECT' | 'DEFER') {
  const h = unit(e).handoffs.at(-1)!;
  return e.engine.userReasoningAdopt({
    taskId: e.taskId,
    handoffId: h.id,
    expectedRevision: user(e).view.task.revision,
    decision,
    reason: 'A deliberate scope-specific disposition, never root acceptance.',
  });
}
function packet(e: Env, n: UserNextTurnResult) {
  const ctx = JSON.parse(e.artifacts.read(n.turn!.contextArtifactHash).toString('utf8'));
  return JSON.parse(ctx.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0]);
}

function stageRequest(e: Env, turnId: string) {
  const stage = unit(e).stages.find((s) => s.turnId === turnId)!;
  return {
    stageId: stage.id,
    expectedArtifactHash: stage.artifactHash!,
    offsetBytes: 0,
    maxBytes: 16384,
  };
}

describe('manual SINGLE complete local proposal recall', () => {
  it('recovers an earlier unresolved obligation beyond recent messages with ordinary call accounting', () => {
    const e = setup();
    const rootBefore = user(e).state;
    start(e, { maxCalls: 12 });
    const original = proposal('progress', {
      message: 'An early local derivation is incomplete.',
      frontier: {
        summary: 'For e(t+1) <= rho*e(t)+delta, rho is in [0,1).',
        nextSteps: ['Establish the finite geometric bound.'],
        unresolved: ['Prove the boundary lemma at rho=0 before using the limit.'],
      },
    });
    const first = turn(e, original);
    for (let index = 0; index < 5; index++)
      turn(e, proposal('progress', { message: `Later local step ${index}.` }));
    const recall = turn(
      e,
      proposal('recall', { recallReasoningStages: [stageRequest(e, first.turn!.id)] }),
    );
    const beforeRecall = packet(e, recall);
    expect(JSON.stringify(beforeRecall.messages)).not.toContain(original.message);
    expect(beforeRecall.reasoning.localStageHistory[0]).toMatchObject({
      executionKind: 'SINGLE',
      kind: 'progress',
      epoch: 1,
    });
    const n = next(e),
      frame = packet(e, n).reasoning,
      page = frame.localStageRecallPages[0];
    expect(JSON.parse(page.content)).toEqual(original);
    expect(page.complete).toBe(true);
    expect(page.authority).toBe('untrusted-historical-model-proposal');
    expect(frame.execution).toBeUndefined();
    expect(frame.checks).toEqual([]);
    expect(user(e).state.frontier).toEqual(rootBefore.frontier);
    expect(user(e).state.candidate).toBeNull();
    release(e, n);
    settle(e, n, report());
    expect(unit(e).usage).toEqual({ spent: 80, reserved: 0, unknown: 0 });
    expect(unit(e).unit.callsAllocated).toBe(8);
    expect(user(e).run!.stepsAllocated).toBe(8);
    expect(() => handoff(e)).toThrow('independent current-candidate check');
    check(e);
    handoff(e);
    adopt(e, 'INCLUDE');
    expect(user(e).state.candidate).toBeNull();
    expect(user(e).allowedActions.review).toBe(false);
    expect(user(e).reviews).toEqual([]);
  });

  it('retains an old-epoch full report after changed assumptions without inheriting its check', () => {
    const e = setup();
    start(e);
    const first = turn(e, report());
    check(e);
    control(e, 'PAUSE');
    control(e, 'ANSWER', 'Remove connectedness: the graph may be disconnected. Recheck the bound.');
    const epoch = unit(e).unit.epoch;
    expect(unit(e).unit.candidate).toBeNull();
    expect(unit(e).unit.checks).toEqual([]);
    turn(e, proposal('recall', { recallReasoningStages: [stageRequest(e, first.turn!.id)] }));
    const n = next(e),
      body = packet(e, n).reasoning,
      context = JSON.parse(e.artifacts.read(n.turn!.contextArtifactHash).toString('utf8'));
    expect(body.epoch).toBe(epoch);
    expect(body.localStageHistory[0].epoch).toBe(1);
    expect(context.manifest.reasoning.localStageSourceRefs[0].epoch).toBe(1);
    expect(JSON.parse(body.localStageRecallPages[0].content).reasoningReport.assumptions).toEqual([
      'The finite graph is connected.',
    ]);
    expect(body.userMessages.at(-1).text).toContain('may be disconnected');
    expect(body.candidate).toBeNull();
    expect(body.checks).toEqual([]);
    release(e, n);
    settle(e, n, report('PARTIAL'));
    expect(() => handoff(e)).toThrow('independent current-candidate check');
    check(e, 'INCONCLUSIVE');
    expect(handoff(e).handoffs.at(-1)!.producerEpoch).toBe(epoch);
  });

  it.each(['other-unit', 'other-task', 'wrong-hash'] as const)(
    'rejects %s recall without turning the original into new evidence',
    (variant) => {
      const e = setup();
      start(e);
      const first = turn(e, proposal()),
        request = stageRequest(e, first.turn!.id);
      if (variant === 'wrong-hash') request.expectedArtifactHash = 'f'.repeat(64);
      else {
        const s = e.store.getRecord<ReasoningStage>('reasoning-stage', request.stageId)!;
        if (variant === 'other-unit') s.workUnitId = randomUUID();
        else s.taskId = randomUUID();
        e.store.putRecord('reasoning-stage', s.id, s);
      }
      turn(e, proposal('recall', { recallReasoningStages: [request] }));
      expect(unit(e).unit).toMatchObject({ state: 'FAILED', reason: 'REASONING_PROTOCOL_ERROR' });
      expect(unit(e).unit.checks).toEqual([]);
      expect(unit(e).usage.spent).toBe(20);
    },
  );

  it('rechecks the immutable request at consumption and permits cancellation after source loss', () => {
    const e = setup();
    start(e);
    const first = turn(e, proposal()),
      request = stageRequest(e, first.turn!.id);
    turn(e, proposal('recall', { recallReasoningStages: [request] }));
    unlinkSync(e.artifacts.pathFor(first.turn!.requestArtifactHash));
    const before = user(e).view.operations.length;
    expect(() => next(e)).toThrow();
    expect(user(e).view.operations).toHaveLength(before);
    expect(control(e, 'CANCEL').unit.state).toBe('CANCELLED');
  });

  it('rejects a genuine proposal hash relabeled as another frozen local identity', () => {
    const e = setup();
    start(e);
    const first = turn(e, proposal()),
      request = stageRequest(e, first.turn!.id),
      stage = e.store.getRecord<ReasoningStage>('reasoning-stage', request.stageId)!;
    stage.epoch++;
    e.store.putRecord('reasoning-stage', stage.id, stage);
    expect(() => localReasoningPages(unit(e).unit, e.store, e.artifacts, [request])).toThrow(
      /exact accepted local operation/,
    );
  });

  it('pages complete SINGLE originals only on UTF-8 boundaries and rejects EOF as a start', () => {
    const e = setup();
    start(e);
    const first = turn(e, proposal('progress', { message: '检查退化边界，然后继续。' })),
      request = stageRequest(e, first.turn!.id),
      bytes = e.artifacts.read(request.expectedArtifactHash),
      chineseOffset = bytes.indexOf(Buffer.from('检查'));
    const [page] = localReasoningPages(unit(e).unit, e.store, e.artifacts, [
      { ...request, offsetBytes: chineseOffset, maxBytes: 4 },
    ]);
    expect(page!.content).toBe('检');
    expect(page!.nextOffsetBytes).toBe(chineseOffset + 3);
    expect(page!.complete).toBe(false);
    for (const offsetBytes of [chineseOffset + 1, bytes.length])
      expect(() =>
        localReasoningPages(unit(e).unit, e.store, e.artifacts, [
          { ...request, offsetBytes, maxBytes: 4 },
        ]),
      ).toThrow(/UTF-8 boundary/);
  });

  it('cannot admit a pending local recall after the root source version changes', () => {
    const e = setup();
    start(e);
    const first = turn(e, proposal());
    turn(e, proposal('recall', { recallReasoningStages: [stageRequest(e, first.turn!.id)] }));
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: user(e).view.task.revision,
      message: 'The root problem now requires a different domain.',
    });
    expect(unit(e).unit.state).toBe('STALE');
    const before = user(e).view.operations.length;
    expect(() => next(e)).toThrow(/no longer owns this input/);
    expect(user(e).view.operations).toHaveLength(before);
    expect(control(e, 'CANCEL').allowedActions.cancel).toBe(false);
  });

  it('excludes late unaccepted output and keeps AUTO ineligible even with a registered original', () => {
    const e = setup();
    start(e);
    const first = turn(e, proposal()),
      request = stageRequest(e, first.turn!.id),
      late = next(e);
    release(e, late);
    control(e, 'PAUSE');
    settle(e, late, proposal('progress', { message: 'Late obsolete local output.' }));
    expect(unit(e).stages.find((s) => s.turnId === late.turn!.id)!.accepted).toBeUndefined();
    expect(localReasoningHistory(unit(e).unit, e.store).map((s) => s.turnId)).toEqual([
      first.turn!.id,
    ]);
    const automatic = { ...unit(e).unit, origin: 'AUTO' as const };
    expect(localReasoningHistory(automatic, e.store)).toEqual([]);
    expect(() => localReasoningPages(automatic, e.store, e.artifacts, [request])).toThrow(
      /does not authorize/,
    );
  });
});

describe('R1 authoritative single-executor reasoning work units', () => {
  it('starts without model work, is idempotent, and isolates multi-turn frontier/candidate/recall from the root', () => {
    const e = setup();
    turn(e, proposal());
    const source = user(e);
    const rootMessage = source.messages.at(-1)!.id;
    turn(e, proposal('recall', { recallMessageIds: [rootMessage] }));
    const before = user(e),
      started = start(e);
    expect(e.engine.userReasoningStart(started.input).unit.workUnitId).toBe(e.unitId);
    expect(() =>
      e.engine.userReasoningStart({ ...started.input, question: 'Changed content' }),
    ).toThrow('different content');
    expect(unit(e).usage).toEqual({ spent: 0, reserved: 0, unknown: 0 });
    const p = turn(e, proposal());
    expect(p.turn!.reasoning!.workUnitId).toBe(e.unitId);
    const ownMessage = e.store
      .listRecords<{ id: string; reasoningWorkUnitId?: string }>('user-message')
      .find((m) => m.reasoningWorkUnitId === e.unitId)!;
    turn(e, proposal('recall', { recallMessageIds: [ownMessage.id] }));
    const n = next(e);
    expect(packet(e, n).reasoning.question).toContain('bound');
    expect(packet(e, n).messages.some((m: { id: string }) => m.id === ownMessage.id)).toBe(true);
    release(e, n);
    settle(e, n, report());
    expect(unit(e).unit).toMatchObject({ state: 'WAITING', waitReason: 'CHECK' });
    expect(user(e).state.frontier).toEqual(before.state.frontier);
    expect(user(e).state.candidate).toBeNull();
    expect(user(e).state.recallMessageIds).toEqual(before.state.recallMessageIds);
    expect(user(e).messages.some((m) => m.turnId === n.turn!.id)).toBe(false);
    const count = user(e).view.operations.length;
    expect(next(e).turn).toBeNull();
    expect(user(e).view.operations).toHaveLength(count);
    check(e);
    handoff(e);
    adopt(e, 'INCLUDE');
    const resumed = next(e);
    expect(resumed.turn!.reasoning).toBeUndefined();
    expect(packet(e, resumed).reasoningHandoffs[0].decision).toBe('INCLUDE');
    expect(user(e).state.candidate).toBeNull();
    expect(user(e).reviews).toEqual([]);
    expect(unit(e).usage.spent).toBe(30);
  });
  it.each([null, 'SINGLE', 'ULTRA'] as const)(
    'uses a bounded reasoning Run after a delivered root candidate without blocking the %s controller or resuming the root',
    (architecture) => {
      const e = setup();
      if (architecture) new RuntimeAuthority(e.store, e.artifacts).create(e.taskId, architecture);
      const delivered = turn(e, proposal('candidate'));
      const before = user(e);
      /*
       * Delivery ends the chat turn: the root is READY with no reviewer waiting.
       * The internal candidate index still records the version for evaluation and
       * workspace bookkeeping, and it is what the later views can still inspect.
       */
      expect(before.view.task.status).toBe('READY');
      expect(before.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(before.state.candidate).toBeNull();
      expect(before.candidatePortfolio!.candidates.at(-1)!.candidate).toMatchObject({
        turnId: delivered.turn!.id,
        artifactHash: before.turns.at(-1)!.responseArtifactHash,
      });
      start(e, { runPolicy: { maxSteps: 4 } });
      expect(user(e).run!.reasoningOnlyWorkUnitId).toBe(e.unitId);
      expect(user(e).state.candidate).toBeNull();
      if (architecture) {
        expect(user(e).runtime!.state).toHaveProperty('reasoningWorkUnitId', e.unitId);
        expect(user(e).runtime!.state).toHaveProperty(
          architecture === 'SINGLE' ? 'phase' : 'teamPhase',
          'READY',
        );
      }
      turn(e, proposal());
      turn(e, report());
      check(e);
      expect(user(e).run!.state).toBe('STOPPED');
      if (architecture) {
        expect(user(e).runtime!.state).toHaveProperty('reasoningWorkUnitId', null);
        expect(user(e).runtime!.state).toHaveProperty(
          architecture === 'SINGLE' ? 'phase' : 'teamPhase',
          'READY',
        );
      }
      handoff(e);
      adopt(e, 'RETAIN');
      expect(next(e).turn).toBeNull();
      expect(user(e).state.candidate).toBeNull();
      expect(user(e).candidatePortfolio!.candidates.at(-1)!.candidate.artifactHash).toBe(
        before.candidatePortfolio!.candidates.at(-1)!.candidate.artifactHash,
      );
      expect(user(e).state.frontier).toEqual(before.state.frontier);
      expect(user(e).view.budget).toMatchObject({
        spent: 30,
        reserved: 0,
        unknown: 0,
        available: 270,
      });
    },
  );
  it('keeps root paired phase intact while the reasoning primary has a distinct frame', () => {
    const e = setup(300, 0);
    e.engine.userCollaborationConfigure({
      taskId: e.taskId,
      expectedRevision: user(e).view.task.revision,
      reviewer: e.model,
      rounds: 1,
      reason: 'Explicit root pair.',
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: user(e).view.task.revision,
      maxSteps: 16,
    });
    const before = user(e).collaboration!;
    start(e);
    const n = turn(e, report());
    expect(n.turn!.collaboration).toBeUndefined();
    expect(n.turn!.reasoning).toBeDefined();
    expect(packet(e, n).collaboration).toBeUndefined();
    expect(user(e).collaboration!.state).toEqual(before.state);
    check(e);
    handoff(e);
    adopt(e, 'REJECT');
    const root = next(e);
    expect(root.turn!.collaboration!.phase).toBe('SOLVE');
    expect(root.turn!.reasoning).toBeUndefined();
  });
  it.each(['PARTIAL', 'NEEDS_DATA'] as const)(
    'does not resolve the source dependency for %s INCLUDE or DEFER',
    (result) => {
      const e = setup();
      start(e);
      turn(e, report(result));
      check(e, 'INCONCLUSIVE');
      handoff(e);
      adopt(e, 'INCLUDE');
      expect(next(e).turn).toBeNull();
      adopt(e, 'DEFER');
      expect(next(e).turn).toBeNull();
      expect(user(e).state.candidate).toBeNull();
      expect(user(e).reviews).toEqual([]);
      adopt(e, 'RETAIN');
      expect(next(e).turn).not.toBeNull();
    },
  );
  it('does not let a later check rewrite a consumed check history', () => {
    const e = setup();
    start(e);
    turn(e, report());
    check(e);
    handoff(e);
    adopt(e, 'INCLUDE');
    expect(unit(e).allowedActions.check).toBe(false);
    expect(() => check(e, 'FAIL')).toThrow('immutable');
  });
  it('returns only unused ADMITTED allocations on pause, retains ordinals and prevents old release', () => {
    const e = setup(100, 0);
    start(e, { maxCalls: 1, runPolicy: { maxSteps: 1 } });
    const old = next(e);
    expect(unit(e).unit.callsAllocated).toBe(1);
    control(e, 'PAUSE');
    expect(unit(e).unit.callsAllocated).toBe(0);
    expect(user(e).run!.stepsAllocated).toBe(0);
    expect(user(e).view.budget.reserved).toBe(0);
    expect(release(e, old).released).toBe(false);
    control(e, 'RESUME');
    const fresh = next(e);
    expect(fresh.turn!.ordinal).toBeGreaterThan(old.turn!.ordinal);
    expect(fresh.turn!.operationId).not.toBe(old.turn!.operationId);
    expect(user(e).view.budget.reserved).toBe(10);
  });
  it('keeps DISPATCHED/UNKNOWN charged and does not commit a cancelled late tool', () => {
    const e = setup();
    start(e);
    const n = next(e);
    release(e, n);
    control(e, 'CANCEL');
    settle(
      e,
      n,
      proposal('tool', {
        tool: {
          name: 'project.read',
          arguments: { path: 'AGENTS.md', offsetBytes: 0, maxBytes: 1024 },
        },
      }),
    );
    expect(e.store.listRecords('user-tool-request')).toEqual([]);
    expect(unit(e).unit.state).toBe('CANCELLED');
    expect(user(e).view.budget.spent).toBe(10);
    expect(unit(e).unit.candidate).toBeNull();
    e.unitId = randomUUID();
    start(e);
    const uncertain = next(e);
    release(e, uncertain);
    control(e, 'CANCEL');
    settle(e, uncertain, report(), true);
    expect(user(e).view.budget.unknown).toBe(10);
    expect(unit(e).activeOperations[0]).toMatchObject({
      operationId: uncertain.turn!.operationId,
      status: 'UNKNOWN',
    });
  });
  it('supports local needs-input answers without changing root versions or appending root input', () => {
    const e = setup();
    const before = user(e);
    start(e);
    turn(e, proposal('needs_input'));
    expect(unit(e).allowedActions.answer).toBe(true);
    const oldEpoch = unit(e).unit.epoch;
    control(e, 'ANSWER', 'Assume the graph is connected; keep all root constraints.');
    const n = next(e);
    const p = packet(e, n);
    expect(p.reasoning.userMessages[0].text).toContain('connected');
    expect(unit(e).unit.epoch).toBe(oldEpoch + 1);
    expect(user(e).view.task.inputVersion).toBe(before.view.task.inputVersion);
    expect(user(e).messages.filter((m) => m.role === 'user')).toEqual(
      before.messages.filter((m) => m.role === 'user'),
    );
    release(e, n);
    settle(e, n, report());
  });
  it('protects the root tail without creating ghost reservations at the exact budget boundary', () => {
    const low = setup(19);
    start(low);
    expect(next(low).turn).toBeNull();
    expect(unit(low).unit).toMatchObject({ state: 'WAITING', waitReason: 'BUDGET' });
    expect(user(low).view.budget).toMatchObject({ reserved: 0, spent: 0, available: 19 });
    const exact = setup(20);
    start(exact);
    const n = next(exact);
    expect(n.turn).not.toBeNull();
    expect(user(exact).view.budget).toMatchObject({ reserved: 10, available: 10 });
    release(exact, n);
    settle(exact, n, report());
    check(exact);
    handoff(exact);
    adopt(exact, 'INCLUDE');
    const root = next(exact);
    expect(root.turn).not.toBeNull();
    expect(user(exact).view.budget).toMatchObject({ spent: 10, reserved: 10, available: 0 });
  });
  it('invalidates source changes and keeps cancel usable when the optional config original is missing', () => {
    const e = setup();
    start(e);
    const config = unit(e).unit.configArtifactHash;
    unlinkSync(e.artifacts.pathFor(config));
    expect(() => next(e)).toThrow();
    const cancelled = control(e, 'CANCEL');
    expect(cancelled.unit.state).toBe('CANCELLED');
    e.unitId = randomUUID();
    start(e);
    const before = user(e);
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      message: 'A genuine new root instruction changes the source version.',
    });
    expect(unit(e).unit.state).toBe('STALE');
    expect(control(e, 'CANCEL').unit.state).toBe('STALE');
  });
  it('executes an authorized immutable read and exposes its recorded observation to only the selected local frame', () => {
    const e = setup(100, 8, true),
      before = user(e).state.frontier;
    start(e);
    const n = turn(
      e,
      proposal('tool', {
        tool: {
          name: 'project.read',
          arguments: { path: 'premise.txt', offsetBytes: 0, maxBytes: 1024 },
        },
      }),
    );
    const releaseTool = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: user(e).view.task.ownerEpoch,
    });
    expect(releaseTool.released).toBe(true);
    const d = releaseTool.descriptor!;
    if (!('summary' in d)) throw new Error('EXPECTED_PROJECT_DESCRIPTOR');
    const result = executeProjectTool(e.directory, d.summary, d.call),
      resultArtifact = e.artifacts.put(canonicalJson(result)),
      r = releaseTool.request!;
    const receipt = e.artifacts.put(
      canonicalJson({
        version: 1,
        requestId: r.id,
        attemptId: r.attemptId,
        argsHash: r.argsHash,
        snapshotId: r.snapshotId,
        manifestHash: r.manifestHash,
        resultArtifactHash: resultArtifact.hash,
        executorVersion: 'project-readonly-v1',
      }),
    );
    e.engine.userToolResult({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: user(e).view.task.ownerEpoch,
      requestId: r.id,
      receiptArtifactHash: receipt.hash,
    });
    const nextLocal = next(e);
    expect(JSON.stringify(packet(e, nextLocal))).toContain('finite and connected');
    expect(packet(e, nextLocal).reasoning.workUnitId).toBe(e.unitId);
    expect(user(e).state.frontier).toEqual(before);
    expect(n.turn!.reasoning).toBeDefined();
  });
  it('atomically cancels queued local reads even after a reasoning-only run stops', () => {
    const e = setup(100, 0, true);
    start(e, { runPolicy: { maxSteps: 2 } });
    turn(
      e,
      proposal('tool', {
        tool: {
          name: 'project.read',
          arguments: { path: 'premise.txt', offsetBytes: 0, maxBytes: 1024 },
        },
      }),
    );
    expect(e.store.listRecords<{ state: string }>('user-tool-request')[0]!.state).toBe('QUEUED');
    control(e, 'CANCEL');
    expect(e.store.listRecords<{ state: string }>('user-tool-request')[0]!.state).toBe('CANCELLED');
    expect(user(e).run!.state).toBe('STOPPED');
    expect(e.engine.userToolPending({ taskId: e.taskId })).toEqual([]);
    expect(() =>
      e.engine.userStart({
        taskId: e.taskId,
        expectedRevision: user(e).view.task.revision,
        maxSteps: 1,
      }),
    ).not.toThrow();
  });
  it('requires a new exact epoch check after pause and keeps old handoffs visibly stale', () => {
    const e = setup();
    start(e);
    turn(e, report());
    check(e);
    const old = handoff(e).handoffs[0]!;
    control(e, 'PAUSE');
    expect(unit(e).allowedActions.handoff).toBe(false);
    expect(unit(e).handoffs[0]!.freshness).toBe('STALE');
    expect(() => handoff(e)).toThrow('independent current-candidate check');
    expect(() => adopt(e, 'INCLUDE')).toThrow('changed');
    check(e);
    const fresh = handoff(e).handoffs.at(-1)!;
    expect(fresh.producerEpoch).toBe(unit(e).unit.epoch);
    expect(fresh.producerEpoch).toBeGreaterThan(old.producerEpoch);
    expect(e.engine.clusterArtifactReferenced(old.reportArtifactHash)).toBe(true);
  });
  it('does not mutate a delivered root or consumed evidence when an old cancel is replayed', () => {
    const e = setup();
    start(e);
    turn(e, report());
    check(e);
    handoff(e);
    adopt(e, 'INCLUDE');
    const delivered = turn(e, proposal('candidate'));
    const settled = user(e);
    /*
     * There is no post-delivery acceptance step any more: the candidate is the
     * final message of the turn, the task stays READY and the internal index
     * keeps the version. What must not change is the consumed evidence below.
     */
    expect(settled.view.task.status).toBe('READY');
    expect(settled.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(settled.state.candidate).toBeNull();
    expect(settled.candidatePortfolio!.candidates.at(-1)!.candidate).toMatchObject({
      turnId: delivered.turn!.id,
      artifactHash: settled.turns.at(-1)!.responseArtifactHash,
    });
    const before = user(e),
      old = unit(e);
    expect(old.allowedActions.cancel).toBe(false);
    expect(control(e, 'CANCEL')).toEqual(old);
    expect(user(e)).toEqual(before);
    expect(old.handoffs[0]!.freshness).toBe('CURRENT');
  });
  it('does not reopen a delivered candidate after an adopted report original is lost, while root cancellation still works', () => {
    const e = setup();
    start(e);
    turn(e, report());
    check(e);
    handoff(e);
    const adopted = adopt(e, 'INCLUDE');
    const delivered = turn(e, proposal('candidate'));
    const ready = user(e);
    /*
     * Delivery is the end of the chat path: there is no current candidate for the
     * legacy review shell to accept, so losing the adopted report original cannot
     * be bypassed into a human-review receipt either.
     */
    expect(ready.view.task.status).toBe('READY');
    expect(ready.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(ready.state.candidate).toBeNull();
    const candidate = ready.candidatePortfolio!.candidates.at(-1)!.candidate;
    expect(candidate.turnId).toBe(delivered.turn!.id);
    expect(ready.allowedActions.review).toBe(false);
    unlinkSync(e.artifacts.pathFor(adopted.unit.candidate!.reportArtifactHash));
    expect(() =>
      e.engine.userReview({
        taskId: e.taskId,
        expectedRevision: ready.view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
      }),
    ).toThrow('current candidate');
    expect(e.store.listRecords('human-review')).toEqual([]);
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: ready.run!.id,
      expectedOwnerEpoch: ready.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    expect(user(e).view.task.status).toBe('CANCELLED');
  });
});
