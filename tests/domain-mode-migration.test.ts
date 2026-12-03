import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CommandSchema,
  DomainModeSchema,
  ModeSchema,
  TaskSchema,
  canonicalJson,
} from '../packages/contracts/src/index.js';
import {
  CreateUserTaskInputSchema,
  MigrateUserTaskInputSchema,
  UserTaskHandoffSchema,
  type UserTaskView,
} from '../packages/contracts/src/user-task.js';
import {
  SaveRunPresetInputSchema,
  type RunPresetVersion,
} from '../packages/contracts/src/navigation.js';
import {
  CreateAndStartUserTaskInputSchema,
  UserOpenReplayInputSchema,
} from '../packages/contracts/src/user-open.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { createAndStartUserTask } from '../packages/kernel/src/user-open.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { restoreLegacyReasoningMode } from './helpers/legacy-user-mode.js';

const environments: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const env of environments.splice(0)) {
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-domain-mode-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-domain-mode-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    navigation = new NavigationAuthority(store, artifacts, owner),
    approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  environments.push({ directory, store });
  store.putRecord('connection', 'primary', {
    id: 'primary',
    label: 'Offline domain-migration fixture',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const model = {
    connectionId: 'primary',
    connectionRevision: 1,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-price',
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
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Offline R0 protocol fixture only' },
    },
  };
  const create = {
    ...model,
    mode: 'general',
    goal: 'Keep the original goal, constraints, evidence and billing while reading history.',
    hardConstraints: [{ id: 'source', text: 'Preserve original source and receipt identities.' }],
    budgetMicroUsd: 100,
  };
  const presetInput = {
    id: 'current',
    name: 'Current three-domain preset',
    mode: 'general',
    primary: model,
    budgetMicroUsd: 100,
    maxSteps: 3,
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
    collaboration: { kind: 'SINGLE' },
  };
  const preset = navigation.presetSave(presetInput);
  const open = {
    requestId: randomUUID(),
    taskId: randomUUID(),
    presetId: preset.id,
    presetRevision: preset.revision,
    goal: create.goal,
  };
  return {
    directory,
    store,
    artifacts,
    engine,
    navigation,
    approvals,
    model,
    create,
    presetInput,
    preset,
    open,
  };
}
type Env = ReturnType<typeof setup>;

/** A pre-R0 immutable preset snapshot, restored without using the new writer. */
function restoreLegacyPreset(env: Env): RunPresetVersion {
  const { configArtifactHash: _oldHash, ...seed } = env.preset;
  const body = { ...seed, id: 'historical', revision: 4, mode: 'reasoning' as const };
  const configArtifactHash = env.artifacts.put(
    canonicalJson({ version: 1, kind: 'run-preset', ...body }),
  ).hash;
  const preset = { ...body, configArtifactHash };
  env.store.putRecord('run-preset-version', `${preset.id}:${preset.revision}`, preset);
  env.store.putRecord('run-preset', preset.id, { id: preset.id, revision: 4, deletedAt: null });
  return preset;
}
function openLegacy(env: Env, preset: RunPresetVersion, mode?: string) {
  return env.store.transaction(() =>
    createAndStartUserTask(
      env.engine,
      env.navigation,
      {
        ...env.open,
        presetId: preset.id,
        presetRevision: preset.revision,
        ...(mode ? { mode } : {}),
      },
      env.approvals,
    ),
  );
}
function createLegacyTask(env: Env) {
  const id = randomUUID();
  env.engine.userCreate(id, env.create);
  restoreLegacyReasoningMode(env.store, id);
  return id;
}
function start(env: Env, taskId: string) {
  return env.engine.userStart({
    taskId,
    expectedRevision: env.engine.view(taskId).task.revision,
    maxSteps: 3,
  });
}
function issue(env: Env, taskId: string) {
  const user = env.engine.userGet({ taskId })!;
  return env.engine.userNextTurn({
    id: randomUUID(),
    taskId,
    ownerEpoch: user.view.task.ownerEpoch,
    runId: user.run!.id,
  });
}
function settleCandidate(env: Env, taskId: string) {
  const issued = issue(env, taskId),
    execution = issued.execution!;
  const ownerEpoch = env.engine.view(taskId).task.ownerEpoch;
  env.engine.modelRelease({
    id: randomUUID(),
    taskId,
    ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = env.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'candidate',
      message: 'Explicit offline actor fixture, not a real model correctness result.',
      frontier: { summary: 'Historical candidate', nextSteps: [], unresolved: [] },
    }),
  );
  const stream = env.artifacts.put(
    'R0 source Engine synthetic settlement facts; no network or SDK.',
  );
  env.engine.modelResult(
    {
      id: randomUUID(),
      taskId,
      ownerEpoch,
      operationId: execution.operationId,
      candidateArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: candidate.hash,
      responseArtifactHash: candidate.hash,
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
    },
  );
  return env.engine.userGet({ taskId })!;
}
/**
 * Chat delivery no longer parks a candidate in `state.candidate`; the immutable
 * candidate-version index still records it for evaluation and handoff.
 */
function deliveredCandidate(view: UserTaskView) {
  const candidate = view.candidatePortfolio?.candidates.find(
    (entry) => entry.candidate.scopeId === null,
  )?.candidate;
  if (!candidate) throw new Error('DELIVERED_CANDIDATE_MISSING');
  return candidate;
}

describe('R0 new-domain writers and immutable four-mode history', () => {
  it.each(['coding', 'research', 'general'] as const)(
    'accepts %s at every new-domain input boundary',
    (mode) => {
      const env = setup();
      expect(DomainModeSchema.parse(mode)).toBe(mode);
      expect(CreateUserTaskInputSchema.parse({ ...env.create, mode }).mode).toBe(mode);
      expect(
        MigrateUserTaskInputSchema.parse({
          taskId: 'task',
          expectedRevision: 1,
          ...env.model,
          mode,
          reason: 'Explicit new-domain choice.',
        }).mode,
      ).toBe(mode);
      expect(SaveRunPresetInputSchema.parse({ ...env.presetInput, mode }).mode).toBe(mode);
      expect(CreateAndStartUserTaskInputSchema.parse({ ...env.open, mode }).mode).toBe(mode);
    },
  );

  it('rejects reasoning at all new-domain schemas while keeping legacy command and handoff readers', () => {
    const env = setup();
    expect(DomainModeSchema.safeParse('reasoning').success).toBe(false);
    expect(CreateUserTaskInputSchema.safeParse({ ...env.create, mode: 'reasoning' }).success).toBe(
      false,
    );
    expect(
      MigrateUserTaskInputSchema.safeParse({
        taskId: 'task',
        expectedRevision: 1,
        ...env.model,
        mode: 'reasoning',
        reason: 'Invalid new target.',
      }).success,
    ).toBe(false);
    expect(
      SaveRunPresetInputSchema.safeParse({ ...env.presetInput, mode: 'reasoning' }).success,
    ).toBe(false);
    expect(
      CreateAndStartUserTaskInputSchema.safeParse({ ...env.open, mode: 'reasoning' }).success,
    ).toBe(false);
    expect(UserOpenReplayInputSchema.parse({ ...env.open, mode: 'reasoning' }).mode).toBe(
      'reasoning',
    );
    expect(
      UserOpenReplayInputSchema.safeParse({ ...env.open, mode: 'reasoning', extra: 'invalid' })
        .success,
    ).toBe(false);
    expect(ModeSchema.parse('reasoning')).toBe('reasoning');
    expect(
      CommandSchema.parse({
        id: randomUUID(),
        protocolVersion: 1,
        type: 'task.create',
        payload: {
          taskId: 'legacy-fixture',
          title: 'Legacy G0 fixture lane',
          mode: 'reasoning',
          budgetLimit: 100,
          criteria: [
            {
              id: 'proof',
              description: 'Check the certificate.',
              checkerId: 'reasoning-induction',
            },
          ],
          allowedCapabilities: [],
          modelBinding: { provider: 'mock', model: 'legacy', revision: 1 },
        },
      }).payload,
    ).toHaveProperty('mode', 'reasoning');
    const strategy = { mode: 'reasoning', modelBinding: env.preset.primary.modelBinding };
    expect(
      UserTaskHandoffSchema.parse({
        id: 'old-handoff',
        taskId: 'old-task',
        artifactHash: 'a'.repeat(64),
        createdAt: new Date().toISOString(),
        reason: 'Historical four-mode handoff',
        from: strategy,
        to: strategy,
        inputVersion: 1,
        contractVersion: 2,
        authorizationVersion: 1,
        sourceRevision: 3,
        committedRevision: 4,
        ownerEpoch: 2,
      }).from.mode,
    ).toBe('reasoning');
  });

  it('rejects actual new-task and preset writes before creating any corresponding records', () => {
    const env = setup(),
      taskId = randomUUID(),
      before = env.navigation.list({});
    expect(() => env.engine.userCreate(taskId, { ...env.create, mode: 'reasoning' })).toThrow();
    expect(() =>
      env.navigation.presetSave({ ...env.presetInput, id: 'invalid', mode: 'reasoning' }),
    ).toThrow();
    expect(env.store.getRecord('task', taskId)).toBeUndefined();
    expect(env.store.getRecord('user-root', taskId)).toBeUndefined();
    expect(env.store.getRecord('run-preset', 'invalid')).toBeUndefined();
    expect(env.navigation.list({})).toEqual(before);
    expect(env.store.listRecords('operation')).toEqual([]);
  });

  it('rejects an actual new reasoning migration target without mutating the current root', () => {
    const env = setup(),
      taskId = randomUUID();
    env.engine.userCreate(taskId, env.create);
    const before = env.engine.userGet({ taskId });
    expect(() =>
      env.engine.userMigrate({
        taskId,
        expectedRevision: before!.view.task.revision,
        ...env.model,
        mode: 'reasoning',
        reason: 'Invalid new target.',
      }),
    ).toThrow();
    expect(env.engine.userGet({ taskId })).toEqual(before);
    expect(env.store.listRecords('user-handoff')).toEqual([]);
  });

  it('reads a historical reasoning preset and its unchanged original after head deletion', () => {
    const env = setup(),
      preset = restoreLegacyPreset(env),
      original = env.artifacts.read(preset.configArtifactHash);
    expect(JSON.parse(original.toString('utf8')).mode).toBe('reasoning');
    expect(env.navigation.presetGet({ presetId: preset.id, revision: 4 })).toEqual(preset);
    expect(env.navigation.list({}).presets.find((p) => p.id === preset.id)).toEqual(preset);
    env.navigation.presetDelete({ presetId: preset.id, expectedRevision: 4 });
    expect(env.navigation.resolvePreset({ presetId: preset.id, revision: 4 })).toEqual(preset);
    expect(env.artifacts.read(preset.configArtifactHash)).toEqual(original);
  });

  it('requires an explicit three-domain override before any legacy-preset chat creation work', () => {
    const env = setup(),
      preset = restoreLegacyPreset(env),
      create = vi.spyOn(env.engine, 'userCreate');
    const before = env.navigation.list({});
    expect(() => openLegacy(env, preset)).toThrow('requires an explicit');
    try {
      openLegacy(env, preset);
    } catch (error) {
      expect(error).toHaveProperty('code', 'LEGACY_MODE_REQUIRES_DOMAIN');
    }
    expect(create).not.toHaveBeenCalled();
    expect(env.store.getRecord('task', env.open.taskId)).toBeUndefined();
    expect(env.store.getRecord('approval-policy', env.open.taskId)).toBeUndefined();
    expect(env.store.listRecords('user-run')).toEqual([]);
    expect(env.store.listRecords('operation')).toEqual([]);
    expect(env.navigation.list({})).toEqual(before);
    expect(env.navigation.presetGet({ presetId: preset.id, revision: 4 })).toEqual(preset);
  });

  it.each(['coding', 'research', 'general'] as const)(
    'opens a legacy preset only with explicit %s while preserving its hash and budget',
    (mode) => {
      const env = setup(),
        preset = restoreLegacyPreset(env),
        original = env.artifacts.read(preset.configArtifactHash);
      const result = openLegacy(env, preset, mode);
      expect(result.view.task.mode).toBe(mode);
      expect(result.view.budget).toMatchObject({
        spent: 0,
        reserved: 0,
        unknown: 0,
        available: 100,
      });
      expect(env.engine.userGet({ taskId: env.open.taskId })!.run).toMatchObject({
        id: result.runId,
        maxSteps: 3,
        stepsAllocated: 0,
      });
      expect(
        env.navigation.list({}).conversations.find((c) => c.taskId === env.open.taskId),
      ).toMatchObject({ presetId: preset.id, presetRevision: 4 });
      expect(env.navigation.presetGet({ presetId: preset.id, revision: 4 })).toEqual(preset);
      expect(env.artifacts.read(preset.configArtifactHash)).toEqual(original);
      expect(env.store.listRecords('operation')).toEqual([]);
    },
  );

  it('saves a new three-domain preset revision without rewriting the exact legacy version', () => {
    const env = setup(),
      preset = restoreLegacyPreset(env),
      original = env.artifacts.read(preset.configArtifactHash);
    const updated = env.navigation.presetSave({
      ...env.presetInput,
      id: preset.id,
      expectedRevision: 4,
      mode: 'research',
    });
    expect(updated).toMatchObject({ id: preset.id, revision: 5, mode: 'research' });
    expect(updated.configArtifactHash).not.toBe(preset.configArtifactHash);
    expect(env.navigation.presetGet({ presetId: preset.id, revision: 4 })).toEqual(preset);
    expect(env.artifacts.read(preset.configArtifactHash)).toEqual(original);
  });

  it('continues an explicitly restored legacy reasoning task through its real frozen turn path', () => {
    const env = setup(),
      taskId = createLegacyTask(env),
      task = TaskSchema.parse(env.store.getRecord('task', taskId));
    const root = env.store.getRecord('user-root', taskId),
      initialBudget = env.engine.view(taskId).budget;
    start(env, taskId);
    const issued = issue(env, taskId);
    expect(issued.turn).not.toBeNull();
    expect(issued.execution!.binding).toEqual(task.modelBinding);
    const context = JSON.parse(
      env.artifacts.read(issued.turn!.contextArtifactHash).toString('utf8'),
    );
    const packet = JSON.parse(
      context.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
    );
    expect(packet.mode).toBe('reasoning');
    expect(packet.rootAuthority.goal).toBe(env.create.goal);
    expect(env.store.getRecord('user-root', taskId)).toEqual(root);
    expect(issued.view.budget.spent).toBe(initialBudget.spent);
    expect(issued.view.budget.reserved).toBe(10);
    expect(issued.view.task.allowedCapabilities).toEqual(task.allowedCapabilities);
    expect(issued.view.task.contractVersion).toBe(task.contractVersion);
    expect(issued.view.task.mode).toBe('reasoning');
  });

  it.each(['coding', 'research', 'general'] as const)(
    'explicitly migrates a settled legacy reasoning source to %s without copying money or losing the delivered candidate',
    (mode) => {
      const env = setup(),
        taskId = createLegacyTask(env);
      start(env, taskId);
      const before = settleCandidate(env, taskId),
        delivered = deliveredCandidate(before),
        candidateHash = delivered.artifactHash,
        original = env.artifacts.read(candidateHash);
      const migrated = env.engine.userMigrate({
        taskId,
        expectedRevision: before.view.task.revision,
        ...env.model,
        mode,
        reason: 'Explicit three-domain continuation of this historical reasoning task.',
      });
      const after = env.engine.userGet({ taskId })!;
      expect(migrated.task.mode).toBe(mode);
      expect(migrated.budget).toEqual(before.view.budget);
      expect(migrated.operations).toEqual(before.view.operations);
      expect(migrated.task.allowedCapabilities).toEqual(before.view.task.allowedCapabilities);
      expect(migrated.task.inputVersion).toBe(before.view.task.inputVersion);
      expect(migrated.task.contractVersion).toBe(before.view.task.contractVersion + 1);
      expect(migrated.task.ownerEpoch).toBe(before.view.task.ownerEpoch + 1);
      expect(after.root.goal).toBe(before.root.goal);
      expect(after.root.hardConstraints).toEqual(before.root.hardConstraints);
      expect(after.handoff).toMatchObject({
        from: { mode: 'reasoning' },
        to: { mode },
      });
      expect(after.state.candidate).toBeNull();
      expect(after.messages.map((message) => message.artifactHash)).toEqual(
        before.messages.map((message) => message.artifactHash),
      );
      const handoff = JSON.parse(env.artifacts.read(after.handoff!.artifactHash).toString('utf8'));
      expect(handoff.state.candidate).toBeNull();
      expect(handoff.artifactReferences).toContain(candidateHash);
      expect(
        handoff.turns.find((turn: { id: string }) => turn.id === delivered.turnId),
      ).toMatchObject({ responseArtifactHash: candidateHash });
      expect(env.artifacts.read(candidateHash)).toEqual(original);
    },
  );

  it('reads a cancelled legacy task without configuration reviving it or replacing its ledger', () => {
    const env = setup(),
      taskId = createLegacyTask(env);
    start(env, taskId);
    const current = env.engine.userGet({ taskId })!;
    env.engine.userStop({
      taskId,
      expectedRunId: current.run!.id,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    const before = env.engine.userGet({ taskId })!;
    expect(before.view.task).toMatchObject({ mode: 'reasoning', status: 'CANCELLED' });
    expect(() =>
      env.engine.userMigrate({
        taskId,
        expectedRevision: before.view.task.revision,
        ...env.model,
        mode: 'general',
        reason: 'Configuration cannot revive cancelled work.',
      }),
    ).toThrowError(expect.objectContaining({ code: 'TASK_STOPPED' }));
    expect(env.engine.userGet({ taskId })).toEqual(before);
    expect(before.view.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0, available: 100 });
  });

  it('reads a legacy accepted task without changing its candidate, receipts, source artifacts or authority', () => {
    const env = setup(),
      taskId = createLegacyTask(env);
    start(env, taskId);
    /*
     * Chat delivery never enters ACCEPTED any more, but the retained-candidate
     * compatibility path still does: an explicit selection followed by the
     * independent review interface is the only way to freeze an accepted task.
     */
    const delivered = settleCandidate(env, taskId),
      deliveredVersion = deliveredCandidate(delivered),
      selected = env.engine.userSelectCandidate({
        taskId,
        expectedRevision: delivered.view.task.revision,
        candidateId: deliveredVersion.id,
        artifactHash: deliveredVersion.artifactHash,
        reason: 'Explicitly retain the delivered candidate for the acceptance reader.',
      });
    env.engine.userReview({
      taskId,
      expectedRevision: selected.task.revision,
      turnId: deliveredVersion.turnId,
      artifactHash: deliveredVersion.artifactHash,
      decision: 'APPROVE',
    });
    const before = env.engine.userGet({ taskId })!,
      receipts = env.store.listRecords('human-review');
    const original = env.artifacts.read(before.state.candidate!.artifactHash);
    expect(TaskSchema.parse(before.view.task).mode).toBe('reasoning');
    expect(before.view.task.status).toBe('ACCEPTED');
    expect(() =>
      env.engine.userMigrate({
        taskId,
        expectedRevision: before.view.task.revision,
        ...env.model,
        mode: 'general',
        reason: 'Cannot revive accepted work via mode configuration.',
      }),
    ).toThrowError(expect.objectContaining({ code: 'TASK_STOPPED' }));
    expect(env.engine.userGet({ taskId })).toEqual(before);
    expect(env.store.listRecords('human-review')).toEqual(receipts);
    expect(env.artifacts.read(before.state.candidate!.artifactHash)).toEqual(original);
    expect(before.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0, available: 90 });
  });
});
