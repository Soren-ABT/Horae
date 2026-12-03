import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { WorkProposal, UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import { estimateReservation } from '../packages/providers/src/billing.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-auto-reasoning-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 300, maxSteps = 16) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-auto-reasoning-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  envs.push({ directory, store });
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline AUTO fixture',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const z = { numerator: 0, denominator: 1 },
    model = {
      connectionId: 'model',
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: {
        id: 'price',
        revision: 1,
        provider: 'openai',
        model: 'offline',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: { input: z, output: z, cachedInput: z, cacheWriteShort: z, cacheWriteLong: z },
        fixedRequestMicroUsd: 10,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 1000,
        provenance: {
          kind: 'user-configured',
          reference: 'Source Engine offline synthetic facts; no network/SDK or tariff claim',
        },
      },
    };
  engine.userCreate(taskId, {
    ...model,
    mode: 'general',
    goal: 'Keep root work, obligations and budget authoritative.',
    hardConstraints: [{ id: 'truth', text: 'Advice is not proof.' }],
    budgetMicroUsd: budget,
  });
  if (maxSteps)
    engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps });
  return { directory, store, artifacts, engine, taskId, model, owner };
}
type Env = ReturnType<typeof setup>;
const get = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
function policy(e: Env, mode: 'OFF' | 'MANUAL' | 'AUTO', extra: Record<string, unknown> = {}) {
  return e.engine.userReasoningPolicyConfigure({
    taskId: e.taskId,
    expectedRevision: get(e).view.task.revision,
    mode,
    reason: 'Explicit user policy, not an execution request.',
    ...extra,
  });
}
function next(e: Env) {
  const u = get(e);
  return e.engine.userNextTurn({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: u.view.task.ownerEpoch,
    runId: u.run!.id,
  });
}
function p(message = 'Repeated root progress'): WorkProposal {
  return {
    version: 1,
    kind: 'progress',
    message,
    frontier: {
      summary: 'The same public frontier.',
      nextSteps: ['Identify a discriminating step.'],
      unresolved: ['The main obligation remains.'],
    },
  };
}
function advice(): WorkProposal {
  return {
    ...p('A bounded unverified diagnosis.'),
    kind: 'candidate',
    reasoningReport: {
      result: 'PARTIAL',
      claims: [{ id: 'possible-gap', text: 'The recurrence may depend on an unstated condition.' }],
      assumptions: [],
      unresolved: ['Check the condition independently.'],
    },
  };
}
function release(e: Env, n: UserNextTurnResult) {
  return e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: get(e).view.task.ownerEpoch,
    operationId: n.turn!.operationId,
  });
}
function settle(e: Env, n: UserNextTurnResult, body: WorkProposal, unknown = false) {
  const a = e.artifacts.put(canonicalJson(body)),
    stream = e.artifacts.put(
      'Explicit source Engine synthetic settlement facts, no external model.',
    ),
    execution = n.execution!;
  return e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: get(e).view.task.ownerEpoch,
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
      billing: unknown
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'USAGE_MISSING',
            profileHash: execution.priceProfileHash,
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
function turn(e: Env, body = p()) {
  const n = next(e);
  expect(n.turn).not.toBeNull();
  release(e, n);
  settle(e, n, body);
  return n;
}
function repeated(e: Env) {
  turn(e);
  turn(e);
  expect(get(e).state.repeatedProposals).toBe(2);
}
function unit(e: Env, id?: string) {
  const workUnitId =
    id ?? e.engine.userReasoningList({ taskId: e.taskId }).units.at(-1)!.workUnitId;
  return e.engine.userReasoningGet({ taskId: e.taskId, workUnitId });
}
function packet(e: Env, n: UserNextTurnResult) {
  const c = JSON.parse(e.artifacts.read(n.turn!.contextArtifactHash).toString('utf8'));
  return JSON.parse(c.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0]);
}
function response(
  e: Env,
  n: UserNextTurnResult,
  body: WorkProposal,
  decision: 'USE_AS_HYPOTHESIS' | 'RETAIN' | 'REJECT' | 'NEEDS_INPUT' = 'RETAIN',
) {
  const a = packet(e, n).reasoningAutoAdvisory;
  return {
    ...body,
    reasoningDisposition: {
      workUnitId: a.workUnitId,
      workUnitEpoch: a.workUnitEpoch,
      reportArtifactHash: a.reportArtifactHash,
      decision,
      reason: 'Explicit root-model scope disposition; no proof or human check.',
    },
  } as WorkProposal;
}
const triggers = (e: Env) =>
  e.engine.userReasoningTriggers({ taskId: e.taskId, limit: 32 }).triggers;

describe('R2 bounded observable AUTO reasoning policy', () => {
  it('defaults to MANUAL and configures without any model allocation, run or budget changes', () => {
    const e = setup(),
      before = get(e);
    expect(e.engine.userReasoningPolicyGet({ taskId: e.taskId }).policy).toMatchObject({
      mode: 'MANUAL',
      revision: 0,
    });
    policy(e, 'OFF');
    expect(get(e).view.operations).toEqual(before.view.operations);
    expect(get(e).view.budget).toEqual(before.view.budget);
    expect(get(e).run).toEqual(before.run);
    const u = get(e);
    expect(() =>
      e.engine.userReasoningStart({
        taskId: e.taskId,
        workUnitId: randomUUID(),
        expectedRevision: u.view.task.revision,
        expectedRunId: u.run!.id,
        expectedOwnerEpoch: u.view.task.ownerEpoch,
        question: 'Explicit local question',
      }),
    ).toThrow('Enable manual');
    policy(e, 'MANUAL');
    repeated(e);
    expect(next(e).turn!.reasoning).toBeUndefined();
    expect(triggers(e)).toEqual([]);
  });
  it('runs one no-tool helper, demands an exact root disposition and delivers with the unverified usage exposed', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    const original = get(e).state.frontier,
      helper = next(e),
      frame = helper.turn!.reasoning!;
    expect(frame).toBeDefined();
    expect(packet(e, helper).reasoning.origin).toBe('AUTO');
    expect(packet(e, helper).availableToolCallSchema).toBeNull();
    expect(triggers(e)[0]).toMatchObject({
      status: 'STARTED',
      reason: 'ROOT_PROGRESS_REPEAT',
      workUnitId: frame.workUnitId,
    });
    release(e, helper);
    settle(e, helper, advice());
    const ready = unit(e, frame.workUnitId);
    expect(ready.unit).toMatchObject({
      origin: 'AUTO',
      state: 'RETURNED',
      checks: [],
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
    });
    expect(ready.allowedActions.check).toBe(false);
    expect(ready.allowedActions.handoff).toBe(false);
    expect(() =>
      e.engine.userReasoningCheck({
        taskId: e.taskId,
        workUnitId: frame.workUnitId,
        expectedRevision: ready.unit.revision,
        expectedEpoch: ready.unit.epoch,
        candidateTurnId: ready.unit.candidate!.turnId,
        candidateArtifactHash: ready.unit.candidate!.artifactHash,
        status: 'PASS',
        reason: 'Must not fabricate a human gate.',
      }),
    ).toThrow('no human');
    expect(get(e).state.frontier).toEqual(original);
    expect(e.store.listRecords('reasoning-check')).toEqual([]);
    expect(e.store.listRecords('human-review')).toEqual([]);
    const root = next(e);
    expect(root.turn!.reasoning).toBeUndefined();
    expect(root.turn!.reasoningAdvisory!.workUnitId).toBe(frame.workUnitId);
    release(e, root);
    settle(
      e,
      root,
      response(
        e,
        root,
        {
          ...p('Final root deliverable with conditional advice explicitly scoped.'),
          kind: 'candidate',
        },
        'USE_AS_HYPOTHESIS',
      ),
    );
    const pending = get(e);
    expect(pending.reasoningAdvisories[0]!.status).toBe('DISPOSITIONED');
    /*
     * A candidate is delivered, not accepted: the run stops with DELIVERED, the
     * task stays READY, and the AUTO advice remains visibly unverified. The
     * candidate index still records the version for evaluation bookkeeping.
     */
    expect(pending.view.task.status).toBe('READY');
    expect(pending.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(pending.state.candidate).toBeNull();
    expect(pending.view.budget).toMatchObject({
      spent: 40,
      reserved: 0,
      unknown: 0,
      available: 260,
    });
    expect(pending.reasoningAdvisories[0]).toMatchObject({
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
      reportArtifactHash: ready.unit.candidate!.reportArtifactHash,
    });
    expect(pending.candidatePortfolio!.candidates.at(-1)!.candidate).toMatchObject({
      turnId: root.turn!.id,
      artifactHash: pending.turns.at(-1)!.responseArtifactHash,
    });
    expect(pending.reviews).toEqual([]);
    expect(e.store.listRecords('reasoning-check')).toEqual([]);
    expect(e.store.listRecords('human-review')).toEqual([]);
  });
  it('does not reset the original repeat breaker merely by adding the required root disposition', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const root = next(e);
    release(e, root);
    settle(e, root, response(e, root, p(), 'RETAIN'));
    expect(get(e).state.repeatedProposals).toBe(3);
    /*
     * The counter is what proves the breaker was not reset, and it is still 3. But
     * three repeats is no longer a stop: the loop keeps running and the model gets
     * a reminder it can act on instead of losing the task.
     */
    expect(get(e).run).toMatchObject({ state: 'ACTIVE' });
    expect(
      e.store.events(e.taskId).some((event) => event.type === 'RepeatedProposalReminder'),
    ).toBe(true);
    expect(get(e).view.operations).toHaveLength(4);
    expect(next(e).turn).not.toBeNull();
  });
  it('stops after a missing or forged report disposition and never silently spends a third additional call', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const root = next(e);
    release(e, root);
    settle(e, root, { ...p('Unbound answer'), kind: 'candidate' });
    expect(get(e).run).toMatchObject({
      state: 'STOPPED',
      reason: 'REASONING_DISPOSITION_REQUIRED',
    });
    expect(get(e).state.candidate).toBeNull();
    const count = get(e).view.operations.length;
    expect(next(e).turn).toBeNull();
    expect(get(e).view.operations).toHaveLength(count);
    expect(get(e).reasoningAdvisories[0]!.disposition).toBeNull();
  });
  it('downgrades only AUTO successors and preserves per-run/evidence consumption through policy revisions', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    const helper = next(e),
      oldEpoch = helper.turn!.reasoning!.epoch;
    const off = policy(e, 'OFF');
    expect(off.effect).toMatchObject({
      workUnitId: helper.turn!.reasoning!.workUnitId,
      epochBefore: oldEpoch,
    });
    expect(off.effect!.operationIds).toContain(helper.turn!.operationId);
    expect(get(e).view.budget.reserved).toBe(0);
    expect(get(e).run!.stepsAllocated).toBe(2);
    policy(e, 'AUTO');
    const normal = next(e);
    expect(normal.turn!.reasoning).toBeUndefined();
    const rows = triggers(e);
    expect(rows.some((t) => t.reason === 'RUN_AUTO_LIMIT')).toBe(true);
    expect(new Set(rows.map((t) => t.evidenceKey)).size).toBe(1);
    expect(rows.filter((t) => t.workUnitId !== null)).toHaveLength(1);
  });
  it('keeps an already dispatched AUTO call billable after disabling policy and rejects its late candidate', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    const helper = next(e);
    release(e, helper);
    policy(e, 'MANUAL');
    settle(e, helper, advice(), true);
    expect(get(e).view.budget).toMatchObject({ spent: 20, unknown: 10 });
    expect(unit(e).unit).toMatchObject({ state: 'CANCELLED', candidate: null });
    expect(get(e).reasoningAdvisories).toEqual([]);
    expect(next(e).turn).toBeNull();
    expect(get(e).run!.reason).toBe('UNKNOWN_EFFECT_OR_BILL');
  });
  it('keeps another task’s reasoning operation out of the budget for the root response', () => {
    const e = setup();
    policy(e, 'AUTO', { maxAutoMicroUsd: 20 });
    repeated(e);
    const helper = turn(e, advice());
    const source = helper.turn!;
    e.store.putRecord('user-turn', 'foreign-turn', {
      ...source,
      id: 'foreign-turn',
      taskId: 'other-task',
      operationId: 'foreign-operation',
    });
    e.store.putRecord('operation', 'foreign-operation', {
      id: 'foreign-operation',
      taskId: 'other-task',
      status: 'SUCCEEDED',
      actualCost: 100,
      reserve: 100,
    });
    expect(next(e).turn?.reasoningAdvisory?.workUnitId).toBe(source.reasoning!.workUnitId);
  });
  it('protects helper+root-response and original root tail, not just the helper reservation', () => {
    const low = setup(49);
    policy(low, 'AUTO');
    repeated(low);
    const n = next(low);
    expect(n.turn!.reasoning).toBeUndefined();
    expect(triggers(low)[0]!.reason).toBe('AUTO_BUDGET_PROTECTED');
    expect(low.engine.userReasoningList({ taskId: low.taskId }).units).toHaveLength(0);
    const exact = setup(50);
    policy(exact, 'AUTO');
    repeated(exact);
    turn(exact, advice());
    const root = next(exact);
    expect(root.turn!.reasoningAdvisory).toBeDefined();
    expect(get(exact).view.budget).toMatchObject({ spent: 30, reserved: 10, available: 10 });
    release(exact, root);
    settle(exact, root, response(exact, root, { ...p('Finite response'), kind: 'candidate' }));
    expect(get(exact).view.budget).toMatchObject({ spent: 40, reserved: 0, available: 10 });
    const sub = setup();
    policy(sub, 'AUTO', { maxAutoMicroUsd: 19 });
    repeated(sub);
    expect(next(sub).turn!.reasoning).toBeUndefined();
    expect(triggers(sub)[0]!.reason).toBe('AUTO_BUDGET_PROTECTED');
  });
  it('never creates or resumes a run automatically after user pause or unresolved native billing', () => {
    const paused = setup();
    policy(paused, 'AUTO');
    repeated(paused);
    const current = get(paused);
    paused.engine.userPause({
      taskId: paused.taskId,
      expectedRevision: current.view.task.revision,
    });
    expect(next(paused).turn).toBeNull();
    expect(paused.store.listRecords('user-run')).toHaveLength(1);
    expect(triggers(paused)).toEqual([]);
    const unknown = setup();
    policy(unknown, 'AUTO');
    turn(unknown);
    const second = next(unknown);
    release(unknown, second);
    settle(unknown, second, p(), true);
    expect(next(unknown).turn).toBeNull();
    expect(unknown.engine.userReasoningList({ taskId: unknown.taskId }).units).toHaveLength(0);
    expect(get(unknown).view.budget.unknown).toBe(10);
  });
  it('does not bypass a manual work unit or a paired root policy', () => {
    const manual = setup();
    policy(manual, 'AUTO');
    repeated(manual);
    const u = get(manual);
    manual.engine.userReasoningStart({
      taskId: manual.taskId,
      workUnitId: 'manual-priority',
      expectedRevision: u.view.task.revision,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      question: 'An explicit manual question has priority.',
    });
    expect(next(manual).turn!.reasoning!.workUnitId).toBe('manual-priority');
    expect(triggers(manual)).toEqual([]);
    const paired = setup(300, 0);
    paired.engine.userCollaborationConfigure({
      taskId: paired.taskId,
      expectedRevision: get(paired).view.task.revision,
      reviewer: paired.model,
      rounds: 1,
      reason: 'Explicit paired root.',
    });
    paired.engine.userStart({
      taskId: paired.taskId,
      expectedRevision: get(paired).view.task.revision,
      maxSteps: 16,
    });
    policy(paired, 'AUTO');
    repeated(paired);
    expect(next(paired).turn!.reasoning).toBeUndefined();
    expect(triggers(paired)[0]!.reason).toBe('SINGLE_ONLY');
  });
  it('counts cooldown monotonically across new root input rather than resetting to the new version', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const r = next(e);
    release(e, r);
    settle(e, r, response(e, r, p('A distinct real root step'), 'RETAIN'));
    const before = get(e);
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      message: 'A new explicitly scoped question; keep the original hard constraint.',
    });
    e.engine.userStart({
      taskId: e.taskId,
      expectedRevision: get(e).view.task.revision,
      maxSteps: 16,
    });
    repeated(e);
    const fresh = next(e);
    expect(fresh.turn!.reasoning).toBeDefined();
    const rows = triggers(e).filter((t) => t.workUnitId !== null);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.rootTurnCount - rows[0]!.rootTurnCount).toBeGreaterThanOrEqual(3);
    expect(rows[1]!.evidenceKey).not.toBe(rows[0]!.evidenceKey);
  });
  it('rejects a forged exact-report identity before a root candidate or tool request can commit', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const r = next(e),
      body = response(e, r, { ...p('Forged claim'), kind: 'candidate' });
    body.reasoningDisposition!.reportArtifactHash = 'f'.repeat(64);
    release(e, r);
    settle(e, r, body);
    expect(get(e).state.candidate).toBeNull();
    expect(get(e).run!.reason).toBe('REASONING_DISPOSITION_REQUIRED');
    expect(get(e).reasoningAdvisories[0]!.disposition).toBeNull();
  });
  it('cancels only the unreleased root-response successor and returns its unused quota once', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const r = next(e),
      beforeSteps = get(e).run!.stepsAllocated;
    const otherTurn = { ...r.turn!, id: '0', taskId: 'another-task', runId: 'another-run' };
    e.store.putRecord('user-turn', otherTurn.id, otherTurn);
    expect(unit(e).activeOperations).toContainEqual(
      expect.objectContaining({
        operationId: r.turn!.operationId,
        epoch: r.turn!.reasoningAdvisory!.workUnitEpoch,
      }),
    );
    const off = policy(e, 'OFF');
    expect(off.effect!.operationIds).toContain(r.turn!.operationId);
    expect(e.store.getRecord('user-turn', otherTurn.id)).toEqual(otherTurn);
    expect(e.store.getRecord('user-turn', r.turn!.id)).toMatchObject({ status: 'SUPERSEDED' });
    expect(get(e).run!.stepsAllocated).toBe(beforeSteps - 1);
    expect(get(e).view.budget).toMatchObject({ spent: 30, reserved: 0, unknown: 0 });
    expect(release(e, r).released).toBe(false);
    expect(next(e).turn!.reasoningAdvisory).toBeUndefined();
    expect(get(e).reasoningAdvisories[0]!.status).toBe('CANCELLED');
  });
  it('rejects root-response submission after a downgrade while preserving an unknown original bill', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    turn(e, advice());
    const r = next(e),
      body = response(e, r, { ...p('Old response'), kind: 'candidate' });
    release(e, r);
    policy(e, 'OFF');
    settle(e, r, body, true);
    expect(get(e).state.candidate).toBeNull();
    expect(get(e).view.budget).toMatchObject({ spent: 30, unknown: 10 });
    expect(unit(e).usage).toEqual({ spent: 10, reserved: 0, unknown: 10 });
    expect(get(e).reasoningAdvisories[0]!.disposition).toBeNull();
  });
  it('fails closed on an injected mismatch between the two persisted evidence fingerprints', () => {
    const e = setup();
    policy(e, 'AUTO');
    repeated(e);
    const turns = e.store
      .listRecords<import('../packages/contracts/src/user-task.js').UserTurnRecord>('user-turn')
      .sort((a, b) => a.ordinal - b.ordinal);
    const last = turns.at(-1)!;
    e.store.putRecord('user-turn', last.id, { ...last, evidenceFingerprint: 'e'.repeat(64) });
    expect(next(e).turn!.reasoning).toBeUndefined();
    expect(triggers(e)[0]!.reason).toBe('NEW_OR_UNTRACKED_TOOL_EVIDENCE');
    expect(e.engine.userReasoningList({ taskId: e.taskId }).units).toHaveLength(0);
  });
});
