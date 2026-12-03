import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { createCallProfile, PriceProfileSchema } from '../packages/contracts/src/pricing.js';
import type { ConnectionRecord } from '../packages/contracts/src/connections.js';
import { Engine, type ModelResultFacts } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { decideUserTaskOpen } from '../packages/kernel/src/user-open.js';
import { localReasoningPages } from '../packages/kernel/src/reasoning-stages.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { estimateReservation, settleUsage } from '../packages/providers/src/billing.js';
import { collectModelEvidence } from '../packages/providers/src/evidence.js';
import { responseScopeMatches } from '../packages/providers/src/response-scope.js';
import type { ModelExecutionRecord } from '../packages/contracts/src/model-execution.js';

const environments: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of environments.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-model-calls-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 10) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-model-calls-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  const id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  environments.push({ directory, store });
  const makeModel = (id: string, temperature: number) => {
    store.putRecord('connection', id, {
      id,
      label: 'Offline synthetic connection',
      revision: 1,
      provider: 'anthropic',
      model: 'offline-' + id,
      baseUrl: 'https://example.invalid/anthropic',
      parameters: { temperature },
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
    return {
      connectionId: id,
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: createCallProfile({
        id: 'calls-' + id,
        provider: 'anthropic',
        model: 'offline-' + id,
        maxOutputTokens: 1000,
      }),
    };
  };
  const primary = makeModel('root', 0.2),
    alternate = makeModel('local', 0.4);
  engine.userCreate(taskId, {
    ...primary,
    mode: 'research',
    goal: 'Keep assumptions and return a scoped answer.',
    budgetMicroUsd: budget,
  });
  return { directory, store, artifacts, owner, engine, taskId, primary, alternate };
}
type Env = ReturnType<typeof setup>;
const user = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
function start(e: Env) {
  e.engine.userStart({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    maxSteps: 10,
  });
}
function next(e: Env) {
  return e.engine.userNextTurn({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: user(e).view.task.ownerEpoch,
    runId: user(e).run!.id,
  });
}
const proposal = (kind = 'progress', extra = {}) => ({
  version: 1,
  kind,
  message: 'Offline public result.',
  frontier: {
    summary: 'Preserve assumption A.',
    nextSteps: ['Read the next source.'],
    unresolved: ['Condition B remains open.'],
  },
  ...extra,
});
function settle(e: Env, execution: ModelExecutionRecord, body = proposal(), terminal = true) {
  e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = e.artifacts.put(canonicalJson(body)),
    stream = e.artifacts.put('Synthetic actor result; not an API quality test.');
  const input = {
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: execution.operationId,
    streamArtifactHash: stream.hash,
    candidateArtifactHash: candidate.hash,
  };
  const facts: ModelResultFacts = {
    reason: terminal ? 'complete' : 'missing_terminal',
    terminal,
    hasErrors: !terminal,
    candidateArtifactHash: candidate.hash,
    responseArtifactHash: candidate.hash,
    streamArtifactHash: stream.hash,
    billing: settleUsage(execution.priceProfile, {
      provider: execution.binding.provider,
      model: execution.binding.model,
      requestShape: execution.binding.adapterProfile,
      terminal,
      nativeUsage: null,
    }),
  };
  const view = e.engine.modelResult(input, facts);
  return { input, facts, view, candidate };
}
function monetary(model: Env['primary']) {
  const rate = { numerator: 0, denominator: 1 };
  return {
    ...model,
    priceProfile: {
      ...model.priceProfile,
      unit: 'microUSD',
      currency: 'USD',
      fixedRequestMicroUsd: 1,
      rates: {
        input: rate,
        output: rate,
        cachedInput: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
    },
  };
}
function beginReasoning(e: Env, execution: unknown = { kind: 'SINGLE', model: e.alternate }) {
  const u = user(e);
  return e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: randomUUID(),
    expectedRevision: u.view.task.revision,
    expectedRunId: u.run?.id ?? null,
    expectedOwnerEpoch: u.view.task.ownerEpoch,
    question: 'Check the intermediate assumption.',
    maxCalls: 8,
    execution,
  });
}

describe('unpriced model request accounting', () => {
  it.each(['openai', 'google'] as const)(
    'accepts %s identity without monetary tier metadata only for call accounting',
    (provider) => {
      const frames = (model: string, tier?: string) => [
        {
          type: 'native',
          provider,
          raw:
            provider === 'openai'
              ? {
                  type: 'response.completed',
                  response: { model, ...(tier ? { service_tier: tier } : {}) },
                }
              : { modelVersion: model, usageMetadata: tier ? { serviceTier: tier } : {} },
        },
      ];
      expect(
        responseScopeMatches(
          provider,
          'configured-model',
          frames('configured-model'),
          'modelCalls',
        ),
      ).toBe(true);
      expect(
        responseScopeMatches(provider, 'configured-model', frames('configured-model'), 'microUSD'),
      ).toBe(false);
      expect(
        responseScopeMatches(provider, 'configured-model', frames('different-model'), 'modelCalls'),
      ).toBe(false);
      expect(responseScopeMatches(provider, 'configured-model', [], 'modelCalls')).toBe(false);
      expect(
        responseScopeMatches(
          provider,
          'configured-model',
          frames('configured-model', provider === 'openai' ? 'default' : 'standard'),
          'microUSD',
        ),
      ).toBe(true);
      expect(
        responseScopeMatches(
          provider,
          'configured-model',
          frames('configured-model', 'nonstandard'),
          'microUSD',
        ),
      ).toBe(false);
    },
  );
  it('counts only request allowance and never creates a zero-dollar price or known bill', () => {
    const e = setup(2);
    expect(e.primary.priceProfile).not.toHaveProperty('rates');
    expect(PriceProfileSchema.safeParse({ ...e.primary.priceProfile, rates: {} }).success).toBe(
      false,
    );
    expect(estimateReservation(e.primary.priceProfile)).toMatchObject({
      reserveMicroUsd: 1,
      unit: 'modelCalls',
    });
    start(e);
    const first = next(e).execution!;
    expect(first.config.parameters).toEqual({ temperature: 0.2 });
    expect(first.binding.parameters).toEqual({ temperature: 0.2 });
    const settled = settle(e, first);
    expect(settled.facts.billing).toMatchObject({ status: 'UNPRICED', costMicroUsd: null });
    expect(settled.view.task.budgetUnit).toBe('modelCalls');
    expect(settled.view.budget).toMatchObject({ spent: 1, reserved: 0, available: 1 });
    expect(settled.view.operations[0]).toMatchObject({ status: 'SUCCEEDED', actualCost: 1 });
    e.engine.modelResult({ ...settled.input, id: randomUUID() }, settled.facts);
    expect(e.engine.view(e.taskId).budget.spent).toBe(1);
    settle(e, next(e).execution!);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 2, available: 0 });
    expect(next(e).execution).toBeNull();
  });
  it('retains unknown transport reservations and never re-releases an uncertain request', () => {
    const e = setup();
    start(e);
    const execution = next(e).execution!;
    settle(e, execution, proposal(), false);
    expect(e.engine.view(e.taskId).operations[0]).toMatchObject({
      status: 'UNKNOWN',
      actualCost: null,
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({
      spent: 0,
      reserved: 0,
      unknown: 1,
      available: 9,
    });
    expect(
      e.engine.modelRelease({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: execution.operationId,
      }).released,
    ).toBe(false);
  });
  it('releases unused admission on cancellation without consuming a request', () => {
    const e = setup();
    start(e);
    next(e);
    e.engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.cancel',
      payload: {
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        expectedRevision: e.engine.view(e.taskId).task.revision,
      },
    });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 0, reserved: 0, available: 10 });
  });
  it('freezes generation settings and refuses a changed connection before release', () => {
    const e = setup();
    start(e);
    const execution = next(e).execution!;
    const connection = e.store.getRecord<ConnectionRecord>('connection', 'root')!;
    e.store.putRecord('connection', 'root', { ...connection, parameters: { temperature: 0.9 } });
    expect(() =>
      e.engine.modelRelease({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        operationId: execution.operationId,
      }),
    ).toThrow(/configuration/);
    expect(e.engine.view(e.taskId).budget.spent).toBe(0);
  });
  it('allows self-selected SINGLE original recall without masquerading as the root model', () => {
    const e = setup();
    start(e);
    const begun = beginReasoning(e),
      id = begun.unit.workUnitId;
    expect(begun.unit.slot.modelBinding.connectionId).toBe('local');
    const configuration = JSON.parse(
      e.artifacts.read(begun.unit.configArtifactHash).toString('utf8'),
    );
    expect(configuration.root.modelBinding.connectionId).toBe('root');
    expect(configuration.slot.modelBinding.connectionId).toBe('local');
    const original = next(e),
      result = settle(e, original.execution!);
    expect(original.execution!.config.parameters).toEqual({ temperature: 0.4 });
    const current = e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: id });
    const pages = localReasoningPages(current.unit, e.store, e.artifacts, [
      {
        stageId: original.turn!.id,
        expectedArtifactHash: result.candidate.hash,
        offsetBytes: 0,
        maxBytes: 16384,
      },
    ]);
    expect(JSON.parse(pages[0]!.content).frontier.unresolved).toEqual([
      'Condition B remains open.',
    ]);
    expect(current.usage.spent).toBe(1);
    expect(current.unit.state).toBe('ACTIVE');
  });
  it('rejects mixed accounting in handoff, reviewer, workers and local reasoning before state changes', () => {
    const e = setup(),
      other = monetary(e.alternate),
      before = e.engine.view(e.taskId).task;
    expect(() =>
      e.engine.userMigrate({
        taskId: e.taskId,
        expectedRevision: before.revision,
        mode: 'general',
        ...other,
        reason: 'No unit conversion',
      }),
    ).toThrow(/accounting unit/);
    expect(() =>
      e.engine.userCollaborationConfigure({
        taskId: e.taskId,
        expectedRevision: before.revision,
        reviewer: other,
        rounds: 1,
        reason: 'No unit conversion',
      }),
    ).toThrow(/accounting/);
    expect(() =>
      e.engine.userClusterConfigure({
        taskId: e.taskId,
        expectedRevision: before.revision,
        strategy: 'DELEGATED',
        roles: [
          {
            id: 'worker',
            label: 'Worker',
            model: other,
            allowedTools: [],
            writePaths: [],
            canSpawn: false,
          },
        ],
        maxActive: 2,
        maxDepth: 1,
        maxTurnsPerScope: 2,
        reason: 'No unit conversion',
      }),
    ).toThrow(/accounting unit/);
    expect(() => beginReasoning(e, { kind: 'SINGLE', model: other })).toThrow(/accounting unit/);
    expect(() =>
      beginReasoning(e, {
        kind: 'SEQUENTIAL_REVIEW',
        solver: e.primary,
        critic: other,
        synthesis: { reuse: 'SOLVER' },
        rounds: 1,
        reason: 'No unit conversion',
      }),
    ).toThrow(/accounting unit/);
    expect(e.engine.view(e.taskId).task).toEqual(before);
  });
  it('accepts cumulative Anthropic-compatible usage without requiring monetary tariff extensions', async () => {
    const e = setup();
    const raw = [
      {
        type: 'message_start',
        message: {
          id: 'message',
          model: e.primary.priceProfile.model,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: JSON.stringify(proposal('candidate')) },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          input_tokens: 120,
          output_tokens: 20,
          cache_read_input_tokens: 80,
          cache_creation_input_tokens: 0,
        },
      },
      { type: 'message_stop' },
    ];
    const evidence = await collectModelEvidence(
      'anthropic',
      raw.map((value) => ({ type: 'native', provider: 'anthropic', raw: value })),
    );
    expect(evidence.terminal).toBe(true);
    expect(evidence.nativeUsage).toMatchObject({
      input_tokens: 120,
      output_tokens: 20,
      cache_read_input_tokens: 80,
    });
    expect(
      settleUsage(e.primary.priceProfile, {
        provider: 'anthropic',
        model: e.primary.priceProfile.model,
        requestShape: e.primary.priceProfile.requestShape,
        terminal: evidence.terminal,
        nativeUsage: evidence.nativeUsage,
      }),
    ).toMatchObject({ status: 'UNPRICED', costMicroUsd: null });
  });
  it('runs a three-role local review on the shared request ledger', () => {
    const e = setup();
    start(e);
    const begun = beginReasoning(e, {
      kind: 'SEQUENTIAL_REVIEW',
      solver: e.primary,
      critic: e.alternate,
      synthesis: { reuse: 'SOLVER' },
      rounds: 1,
      reason: 'Independent local review',
    });
    const report = {
      result: 'PARTIAL',
      claims: [{ id: 'claim', text: 'A conditional result.' }],
      assumptions: ['A'],
      unresolved: ['B'],
    };
    const solve = next(e),
      solved = settle(e, solve.execution!, proposal('candidate', { reasoningReport: report }));
    const critique = next(e);
    expect(critique.execution!.binding.connectionId).toBe('local');
    const reviewed = settle(
      e,
      critique.execution!,
      proposal('review', {
        review: {
          candidateTurnId: solve.turn!.id,
          candidateArtifactHash: solved.candidate.hash,
          findings: [],
        },
      }),
    );
    settle(
      e,
      next(e).execution!,
      proposal('candidate', {
        reasoningReport: report,
        reviewResponse: { reviewArtifactHash: reviewed.candidate.hash, responses: [] },
      }),
    );
    const finished = e.engine.userReasoningGet({
      taskId: e.taskId,
      workUnitId: begun.unit.workUnitId,
    });
    expect(finished.unit).toMatchObject({ state: 'WAITING', waitReason: 'CHECK' });
    expect(finished.usage).toEqual({ spent: 3, reserved: 0, unknown: 0 });
    expect(e.engine.view(e.taskId).budget.spent).toBe(3);
  });
  it('charges worker requests once and protects two remaining root integration requests', () => {
    const e = setup(4);
    e.engine.userClusterConfigure({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
      strategy: 'DELEGATED',
      roles: [
        {
          id: 'worker',
          label: 'Worker',
          model: e.alternate,
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxDepth: 1,
      maxTurnsPerScope: 4,
      reason: 'Explicit local delegation',
    });
    start(e);
    const q = e.engine.userCluster({ taskId: e.taskId });
    e.engine.userClusterAction({
      id: randomUUID(),
      taskId: e.taskId,
      planId: q.plan!.id,
      ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
      scopeId: 'root',
      scopeEpoch: q.plan!.revision,
      action: {
        kind: 'spawn',
        scopeId: 'worker-a',
        roleId: 'worker',
        packet: {
          goal: 'Check a bounded condition.',
          criterionIds: ['human-delivery'],
          acceptance: ['Return a public result.'],
          facts: [],
          obligations: [],
          artifactHashes: [],
        },
        dependencies: [],
      },
    });
    const workerNext = () => {
      const current = e.engine.userCluster({ taskId: e.taskId });
      return e.engine.clusterNext({
        id: randomUUID(),
        taskId: e.taskId,
        planId: current.plan!.id,
        ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
        scopeId: 'worker-a',
        scopeEpoch: current.scopes[0]!.epoch,
      });
    };
    for (let n = 0; n < 2; n++) {
      const issued = workerNext();
      expect(issued.execution!.config.parameters).toEqual({ temperature: 0.4 });
      settle(e, issued.execution!);
      e.engine.clusterObserve({ taskId: e.taskId, operationId: issued.execution!.operationId });
      e.engine.clusterObserve({ taskId: e.taskId, operationId: issued.execution!.operationId });
    }
    expect(workerNext()).toMatchObject({ execution: null, reason: 'BUDGET_PROTECTED' });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 2, available: 2 });
  });
  it('keeps reasoning presets separate from task defaults and atomic first send', () => {
    const e = setup();
    const navigation = new NavigationAuthority(e.store, e.artifacts, e.owner);
    const preset = navigation.presetSave({
      id: 'reasoning-only',
      name: 'Independent reasoning',
      purpose: 'REASONING',
      mode: 'research',
      primary: e.alternate,
      budgetMicroUsd: 8,
      maxSteps: 8,
      collaboration: { kind: 'SINGLE' },
    });
    expect(preset.purpose).toBe('REASONING');
    expect(preset.primary.modelBinding.parameters).toEqual({ temperature: 0.4 });
    expect(() =>
      navigation.preferencesUpdate({ expectedRevision: 1, defaultPresetId: preset.id }),
    ).toThrow(/default task/);
    const taskId = randomUUID();
    const result = decideUserTaskOpen(
      e.store,
      e.engine,
      navigation,
      {
        requestId: randomUUID(),
        taskId,
        presetId: preset.id,
        presetRevision: 1,
        goal: 'Must remain a local preset',
      },
      new ApprovalAuthority(e.store, { task: (id) => e.engine.view(id).task }),
    );
    expect(result).toMatchObject({ kind: 'user-open-refusal', code: 'REASONING_PRESET_NOT_ROOT' });
    expect(e.store.getRecord('task', taskId)).toBeUndefined();
    expect(() =>
      navigation.presetSave({
        id: 'too-many',
        name: 'Invalid reasoning configuration',
        purpose: 'REASONING',
        mode: 'research',
        primary: e.primary,
        budgetMicroUsd: 8,
        maxSteps: 8,
        collaboration: { kind: 'PAIRED', reviewer: e.alternate, rounds: 5 },
      }),
    ).toThrow(/four paired rounds/);
  });
});
