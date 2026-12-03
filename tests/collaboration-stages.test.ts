import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import {
  GetUserCollaborationStagesInputSchema,
  type CollaborationPlan,
  type CollaborationStage,
} from '../packages/contracts/src/collaboration.js';
import type { UserTurnRecord } from '../packages/contracts/src/user-task.js';

const environments: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const { directory, store } of environments.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-stage-pages-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function price(model: string) {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'price-' + model,
    revision: 1,
    provider: 'openai',
    model,
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate,
      cachedInput: rate,
      output: rate,
      cacheWriteShort: rate,
      cacheWriteLong: rate,
    },
    fixedRequestMicroUsd: 1,
    inputTokenCeiling: 1000,
    outputTokenCeiling: 100,
    provenance: { kind: 'user-configured', reference: 'Offline metadata query fixture' },
  };
}
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-stage-pages-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  environments.push({ directory, store });
  const ownerId = randomUUID(),
    engine = new Engine(store, artifacts, {
      id: ownerId,
      epoch: store.claimOwner(ownerId, Date.now(), 60000),
    });
  for (const model of ['solver', 'reviewer'])
    store.putRecord('connection', model, {
      id: model,
      label: model,
      provider: 'openai',
      model,
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
  const taskId = randomUUID();
  const create = (id: string) =>
    engine.userCreate(id, {
      mode: 'general',
      goal: 'Preserve a complete stage metadata history.',
      connectionId: 'solver',
      connectionRevision: 1,
      budgetMicroUsd: 10000,
      maxOutputTokens: 100,
      priceProfile: price('solver'),
    });
  const view = create(taskId);
  const configuration = {
    taskId,
    expectedRevision: view.task.revision,
    reviewer: {
      connectionId: 'reviewer',
      connectionRevision: 1,
      priceProfile: price('reviewer'),
      maxOutputTokens: 100,
    },
    rounds: 8,
    reason: 'Explicit offline stage metadata fixture',
  };
  engine.userCollaborationConfigure(configuration);
  const plan = engine.userGet({ taskId })!.collaboration!;
  return { directory, store, artifacts, engine, taskId, plan, create, configuration };
}
type Env = ReturnType<typeof setup>;
/** Metadata-only fixture, not a claim of model execution or valid acceptance evidence. */
function stage(
  env: Env,
  plan: CollaborationPlan,
  ordinal: number,
  phase: CollaborationStage['phase'] = 'SOLVE',
  round = 1,
) {
  const id = randomUUID(),
    turnId = randomUUID(),
    marker = {
      planId: plan.id,
      revision: plan.revision,
      generation: plan.state.generation,
      phase,
      round,
      inputVersion: plan.state.inputVersion,
      contractVersion: plan.state.contractVersion,
      authorizationVersion: plan.state.authorizationVersion,
    };
  const hash = 'a'.repeat(64);
  const record: CollaborationStage = {
    ...marker,
    id,
    taskId: env.taskId,
    turnId,
    artifactHash: hash,
    stageArtifactHash: 'b'.repeat(64),
    createdAt: new Date(Date.UTC(2026, 0, 1) - ordinal * 1000).toISOString(),
  };
  env.store.putRecord('user-turn', turnId, {
    id: turnId,
    taskId: env.taskId,
    runId: 'metadata-only-run',
    ordinal,
    turnKey: 'metadata-' + ordinal,
    inputVersion: marker.inputVersion,
    contractVersion: marker.contractVersion,
    operationId: 'metadata-operation-' + ordinal,
    status: 'SETTLED',
    contextArtifactHash: hash,
    requestArtifactHash: hash,
    responseArtifactHash: hash,
    proposalKind: phase === 'REVIEW' ? 'review' : 'candidate',
    collaboration: marker,
  } satisfies UserTurnRecord);
  env.store.putRecord('user-collaboration-stage', id, record);
  return record;
}

describe('registered collaboration stage metadata pages', () => {
  it('returns all seventeen stages in issued ordinal order beyond the recent sixteen and keeps generation totals', () => {
    const env = setup();
    for (let i = 0; i < 17; i++)
      stage(
        env,
        env.plan,
        (i + 1) * 3,
        i === 0 ? 'SOLVE' : i % 2 ? 'REVIEW' : 'REVISE',
        i === 0 ? 1 : Math.ceil(i / 2),
      );
    const first = env.engine.userCollaborationStages({ taskId: env.taskId, planId: env.plan.id });
    expect(first.total).toBe(17);
    expect(first.stages).toHaveLength(16);
    expect(first.hasMore).toBe(true);
    expect(first.nextAfterOrdinal).toBe(48);
    expect(first.stages.map((value) => value.ordinal)).toEqual(
      Array.from({ length: 16 }, (_, i) => (i + 1) * 3),
    );
    const last = env.engine.userCollaborationStages({
      taskId: env.taskId,
      planId: env.plan.id,
      afterOrdinal: first.nextAfterOrdinal,
    });
    expect(last.stages.map((value) => value.ordinal)).toEqual([51]);
    expect(last.total).toBe(17);
    expect(last.hasMore).toBe(false);
    expect(last.nextAfterOrdinal).toBeNull();
    const view = env.engine.userGet({ taskId: env.taskId })!.view;
    env.engine.userAppend({
      taskId: env.taskId,
      expectedRevision: view.task.revision,
      message: 'A new input generation.',
    });
    const nextPlan = env.engine.userGet({ taskId: env.taskId })!.collaboration!;
    expect(nextPlan.state.generation).toBe(2);
    stage(env, nextPlan, 60);
    expect(
      env.engine.userCollaborationStages({ taskId: env.taskId, generation: 1, limit: 32 }).total,
    ).toBe(17);
    expect(
      env.engine
        .userCollaborationStages({ taskId: env.taskId, generation: 2 })
        .stages.map((value) => value.ordinal),
    ).toEqual([60]);
    expect(
      env.engine.userCollaborationStages({ taskId: env.taskId, afterOrdinal: 100 }).stages,
    ).toEqual([]);
  });
  it('keeps disabled and replaced registered plans queryable without reading their source artifacts', () => {
    const env = setup();
    stage(env, env.plan, 2);
    const current = env.engine.userGet({ taskId: env.taskId })!.view;
    env.engine.userCollaborationConfigure({
      ...env.configuration,
      expectedRevision: current.task.revision,
    });
    const replacement = env.engine.userGet({ taskId: env.taskId })!.collaboration!;
    stage(env, replacement, 8);
    env.engine.userCollaborationDisable({
      taskId: env.taskId,
      expectedRevision: env.engine.userGet({ taskId: env.taskId })!.view.task.revision,
      reason: 'Return to single execution.',
    });
    unlinkSync(env.artifacts.pathFor(env.plan.configArtifactHash));
    expect(
      env.engine
        .userCollaborationStages({ taskId: env.taskId })
        .stages.map((value) => value.ordinal),
    ).toEqual([2, 8]);
    expect(
      env.engine
        .userCollaborationStages({ taskId: env.taskId, planId: env.plan.id })
        .stages.map((value) => value.ordinal),
    ).toEqual([2]);
    expect(
      env.engine.userCollaborationStages({ taskId: env.taskId, planId: replacement.id }).total,
    ).toBe(1);
  });
  it('excludes orphan plans and rejects cross-task plans or unissued stage metadata', () => {
    const env = setup(),
      valid = stage(env, env.plan, 3);
    env.store.putRecord('user-collaboration-stage', 'orphan', {
      ...valid,
      id: 'orphan',
      planId: 'not-registered',
    });
    expect(env.engine.userCollaborationStages({ taskId: env.taskId }).total).toBe(1);
    expect(() =>
      env.engine.userCollaborationStages({ taskId: env.taskId, planId: 'not-registered' }),
    ).toThrow(/registered collaboration/);
    const otherId = randomUUID();
    env.create(otherId);
    expect(() =>
      env.engine.userCollaborationStages({ taskId: otherId, planId: env.plan.id }),
    ).toThrow(/another task/);
    env.store.putRecord('user-collaboration-stage', 'bad-turn', {
      ...valid,
      id: 'bad-turn',
      turnId: 'never-issued',
    });
    expect(() => env.engine.userCollaborationStages({ taskId: env.taskId })).toThrow(
      /issued task turn/,
    );
  });
  it('rejects invalid cursors, unbounded pages and mutation-shaped extra fields', () => {
    for (const extra of [
      { afterOrdinal: -1 },
      { afterOrdinal: 1.5 },
      { limit: 0 },
      { limit: 33 },
      { generation: 0 },
      { budgetMicroUsd: 1000 },
      { phase: 'COMPLETE' },
    ])
      expect(
        GetUserCollaborationStagesInputSchema.safeParse({ taskId: 'task', ...extra }).success,
      ).toBe(false);
    expect(GetUserCollaborationStagesInputSchema.parse({ taskId: 'task' })).toEqual({
      taskId: 'task',
      afterOrdinal: 0,
      limit: 16,
    });
  });
});
