import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  CreateAndStartUserTaskInputSchema,
  UserOpenReplayInputSchema,
} from '../packages/contracts/src/user-open.js';
import type { NavigationSnapshot } from '../packages/contracts/src/navigation.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { Engine, type TaskView } from '../packages/kernel/src/engine.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { createAndStartUserTask } from '../packages/kernel/src/user-open.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';

const environments: Array<{ dir: string; store: Store; closed: boolean; client?: KernelClient }> =
  [];
afterEach(async () => {
  for (const env of environments.splice(0)) {
    await env.client?.close();
    if (!env.closed) env.store.close();
    if (
      dirname(resolve(env.dir)) !== resolve(tmpdir()) ||
      !basename(env.dir).startsWith('horae-open-project-cas-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-open-project-cas-'));
  const store = openStore(dir),
    artifacts = new ArtifactStore(dir),
    ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const record = { dir, store, closed: false } as (typeof environments)[number];
  environments.push(record);
  const engine = new Engine(store, artifacts, owner);
  const navigation = new NavigationAuthority(store, artifacts, owner);
  const approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  // Trusted immutable snapshot fixture: real artifact hashing and registration,
  // without invoking a native importer or pretending to verify a host directory.
  const snapshot = (id: string) => {
    const file = artifacts.put(`# Captured ${id}\n`),
      createdAt = new Date().toISOString();
    const manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'README.md', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
    return engine.projectRegister({
      id,
      label: id,
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
  };
  const first = snapshot('snapshot-first'),
    second = snapshot('snapshot-second');
  const project = navigation.projectCreate({
    id: 'selected-project',
    name: 'Current project',
    roots: [
      {
        id: 'first',
        label: 'First captured source',
        path: join(dir, 'first'),
        snapshotId: first.id,
      },
      {
        id: 'second',
        label: 'Second captured source',
        path: join(dir, 'second'),
        snapshotId: second.id,
      },
    ],
    primaryRootId: 'first',
  });
  store.putRecord('connection', 'primary', {
    id: 'primary',
    label: 'Offline setup',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const preset = navigation.presetSave({
    id: 'default',
    name: 'Bounded preset',
    mode: 'general',
    primary: {
      connectionId: 'primary',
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
          reference: 'Offline first-send CAS fixture; no model calls',
        },
      },
    },
    budgetMicroUsd: 1000,
    maxSteps: 8,
    collaboration: { kind: 'SINGLE' },
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
  });
  const input = {
    requestId: randomUUID(),
    taskId: randomUUID(),
    presetId: preset.id,
    presetRevision: preset.revision,
    goal: 'Use the exact selected captured project and preserve the root budget.',
    projectId: project.id,
    projectRevision: project.revision,
  };
  return { ...record, record, engine, navigation, approvals, project, first, second, owner, input };
}

function envelope(input: unknown, method = 'desktop.createAndStartUserTask', id = randomUUID()) {
  return {
    id,
    hash: createHash('sha256').update(canonicalJson({ method, input })).digest('hex'),
    input,
  };
}
async function actor(env: ReturnType<typeof fixture>) {
  env.store.releaseOwner(env.owner.id, env.owner.epoch);
  env.store.close();
  env.record.closed = true;
  env.record.client = await KernelClient.open(env.dir);
  return env.record.client;
}
function assertNoCreatedState(env: ReturnType<typeof fixture>) {
  for (const namespace of [
    'task',
    'user-root',
    'user-run',
    'user-state',
    'user-turn',
    'operation',
    'approval-policy',
    'navigation-conversation',
  ])
    expect(env.store.listRecords(namespace), namespace).toEqual([]);
  expect(env.store.events(env.input.taskId, 0)).toEqual([]);
}

describe('first-send project revision compare-and-swap', () => {
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, '1', null, true])(
    'contract: rejects an invalid project revision %j',
    (projectRevision) => {
      const env = fixture();
      for (const schema of [CreateAndStartUserTaskInputSchema, UserOpenReplayInputSchema])
        expect(schema.safeParse({ ...env.input, projectRevision }).success).toBe(false);
    },
  );
  it('contract: requires a project ID when revision is present in fresh and replay envelopes', () => {
    const env = fixture(),
      { projectId: _projectId, ...withoutProject } = env.input;
    for (const schema of [CreateAndStartUserTaskInputSchema, UserOpenReplayInputSchema])
      expect(schema.safeParse(withoutProject).success).toBe(false);
  });
  it('contract: preserves historical payload identity without adding revision or normalizing replay text', () => {
    const env = fixture(),
      { projectRevision: _projectRevision, ...old } = env.input;
    const historical = { ...old, goal: '  Historical goal spacing.  ', mode: 'reasoning' };
    const before = canonicalJson(historical);
    const parsed = UserOpenReplayInputSchema.parse(historical);
    expect(parsed).toEqual(historical);
    expect(canonicalJson(parsed)).toBe(before);
    expect(parsed).not.toHaveProperty('projectRevision');
    expect(parsed).not.toHaveProperty('hardConstraints');
    expect(CreateAndStartUserTaskInputSchema.parse(old)).not.toHaveProperty('projectRevision');
  });
  it('source: rejects a changed primary source before userCreate with zero task, run, budget or navigation state', () => {
    const env = fixture();
    env.navigation.projectUpdate({
      projectId: env.project.id,
      expectedRevision: 1,
      primaryRootId: 'second',
    });
    const create = vi.spyOn(env.engine, 'userCreate');
    expect(() =>
      env.store.transaction(() =>
        createAndStartUserTask(env.engine, env.navigation, env.input, env.approvals),
      ),
    ).toThrow(expect.objectContaining({ code: 'PROJECT_VERSION_CONFLICT' }));
    expect(create).not.toHaveBeenCalled();
    assertNoCreatedState(env);
  });
  it('source: matching revision freezes the original snapshot and later project updates do not change its grant', () => {
    const env = fixture();
    env.store.transaction(() =>
      createAndStartUserTask(env.engine, env.navigation, env.input, env.approvals),
    );
    const before = env.engine.userGet({ taskId: env.input.taskId })!;
    expect(before.projectSnapshot?.id).toBe(env.first.id);
    expect(before.projectGrant?.manifestHash).toBe(env.first.manifestHash);
    env.navigation.projectUpdate({
      projectId: env.project.id,
      expectedRevision: 1,
      primaryRootId: 'second',
    });
    const after = env.engine.userGet({ taskId: env.input.taskId })!;
    expect(after.projectGrant).toEqual(before.projectGrant);
    expect(after.projectSnapshot).toEqual(before.projectSnapshot);
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.run).toEqual(before.run);
  });
  it('source: a historical envelope without revision remains a valid new submission under its original semantics', () => {
    const env = fixture(),
      { projectRevision: _projectRevision, ...old } = env.input;
    env.navigation.projectUpdate({
      projectId: env.project.id,
      expectedRevision: 1,
      primaryRootId: 'second',
    });
    env.store.transaction(() =>
      createAndStartUserTask(env.engine, env.navigation, old, env.approvals),
    );
    expect(env.engine.userGet({ taskId: old.taskId })!.projectSnapshot?.id).toBe(env.second.id);
  });
  it.each(['updated', 'deleted'] as const)(
    'actor: first send after project %s records a terminal refusal with no partial task',
    async (change) => {
      const env = fixture(),
        client = await actor(env);
      if (change === 'updated')
        await client.request(
          'control.navigationProjectUpdate',
          envelope(
            { projectId: env.project.id, expectedRevision: 1, primaryRootId: 'second' },
            'desktop.updateNavigationProject',
          ),
        );
      else
        await client.request(
          'control.navigationProjectDelete',
          envelope(
            { projectId: env.project.id, expectedRevision: 1 },
            'desktop.deleteNavigationProject',
          ),
        );
      const command = envelope(env.input, 'desktop.createAndStartUserTask', env.input.requestId);
      await expect(client.request('control.userOpen', command)).rejects.toMatchObject({
        code: change === 'updated' ? 'PROJECT_VERSION_CONFLICT' : 'PROJECT_NOT_FOUND',
      });
      const decision = await client.request('control.receipt', command);
      expect(decision).toMatchObject({
        found: true,
        result: {
          kind: 'user-open-refusal',
          requestId: env.input.requestId,
          taskId: env.input.taskId,
          code: change === 'updated' ? 'PROJECT_VERSION_CONFLICT' : 'PROJECT_NOT_FOUND',
        },
      });
      // A delayed duplicate cannot create a task after the UI has restored its draft.
      const duplicates = await Promise.allSettled([
        client.request('control.userOpen', command),
        client.request('control.userOpen', command),
      ]);
      expect(duplicates.every((result) => result.status === 'rejected')).toBe(true);
      expect(await client.request('control.receipt', command)).toEqual(decision);
      expect(await client.request('list')).toEqual([]);
      expect(await client.request('control.userTask', { taskId: env.input.taskId })).toBeNull();
      expect(
        (await client.request<NavigationSnapshot>('navigation.list', {})).conversations,
      ).toEqual([]);
    },
  );
  it.each(['updated', 'deleted'] as const)(
    'actor: replays the committed original result after project %s without revalidating CAS or creating another run',
    async (change) => {
      const env = fixture(),
        client = await actor(env);
      const command = envelope(env.input, 'desktop.createAndStartUserTask', env.input.requestId);
      // Treat the first reply as lost to the application and retry its exact envelope.
      const committed = await client.request<{
        result: { view: TaskView; runId: string };
        applied: boolean;
      }>('control.userOpen', command);
      expect(committed.applied).toBe(true);
      const before = await client.request<UserTaskView>('control.userTask', {
        taskId: env.input.taskId,
      });
      if (change === 'updated')
        await client.request(
          'control.navigationProjectUpdate',
          envelope(
            { projectId: env.project.id, expectedRevision: 1, primaryRootId: 'second' },
            'desktop.updateNavigationProject',
          ),
        );
      else
        await client.request(
          'control.navigationProjectDelete',
          envelope(
            { projectId: env.project.id, expectedRevision: 1 },
            'desktop.deleteNavigationProject',
          ),
        );
      const replay = await client.request('control.userOpen', command);
      expect(replay).toEqual({ result: committed.result, applied: false });
      const after = await client.request<UserTaskView>('control.userTask', {
        taskId: env.input.taskId,
      });
      expect(after.projectSnapshot?.id).toBe(env.first.id);
      expect(after.projectGrant).toEqual(before.projectGrant);
      expect(after.run).toEqual(before.run);
      expect(after.view.budget).toEqual({
        limit: 1000,
        spent: 0,
        reserved: 0,
        unknown: 0,
        available: 1000,
      });
      expect(after.view.operations).toEqual([]);
      expect(await client.request<unknown[]>('list')).toHaveLength(1);
      await expect(
        client.request(
          'control.userOpen',
          envelope(
            { ...env.input, projectRevision: 2 },
            'desktop.createAndStartUserTask',
            env.input.requestId,
          ),
        ),
      ).rejects.toThrow('CONTROL_ID_CONFLICT');
    },
  );
  it('actor: a committed legacy no-revision envelope retains its exact hash across project edits, deletion and actor restart', async () => {
    const env = fixture(),
      client = await actor(env),
      { projectRevision: _projectRevision, ...old } = env.input;
    const command = envelope(old, 'desktop.createAndStartUserTask', old.requestId);
    const committed = await client.request<{ result: { view: TaskView; runId: string } }>(
      'control.userOpen',
      command,
    );
    await client.request(
      'control.navigationProjectUpdate',
      envelope(
        { projectId: env.project.id, expectedRevision: 1, primaryRootId: 'second' },
        'desktop.updateNavigationProject',
      ),
    );
    expect(await client.request('control.userOpen', command)).toEqual({
      result: committed.result,
      applied: false,
    });
    await client.request(
      'control.navigationProjectDelete',
      envelope(
        { projectId: env.project.id, expectedRevision: 2 },
        'desktop.deleteNavigationProject',
      ),
    );
    await client.close();
    env.record.client = await KernelClient.open(env.dir);
    expect(await env.record.client.request('control.receipt', command)).toEqual({
      found: true,
      result: committed.result,
    });
    expect(await env.record.client.request('control.userOpen', command)).toEqual({
      result: committed.result,
      applied: false,
    });
    const after = await env.record.client.request<UserTaskView>('control.userTask', {
      taskId: old.taskId,
    });
    expect(after.projectSnapshot?.id).toBe(env.first.id);
    expect(after.run).toMatchObject({
      id: committed.result.runId,
      state: 'PAUSED',
      stepsAllocated: 0,
    });
    expect(after.view.budget.available).toBe(1000);
    expect(after.view.operations).toEqual([]);
    expect(command.input).not.toHaveProperty('projectRevision');
    expect(command.hash).toBe(envelope(old, 'desktop.createAndStartUserTask', old.requestId).hash);
  });
});
