import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { defaultConversationTitle } from '../packages/kernel/src/user-task-read-presentation.js';
import type { RunPresetInput } from '../packages/contracts/src/navigation.js';
const directories: string[] = [],
  stores: Store[] = [];
it('indexes a long opening by its first meaningful sentence or line while preserving short requests', () => {
  const instructions = '周末两组各来两人，在西门交接。'.repeat(5);
  expect(defaultConversationTitle('志愿者交接怎么安排？' + instructions)).toBe(
    '志愿者交接怎么安排？',
  );
  expect(defaultConversationTitle('Review the release plan\n' + instructions)).toBe(
    'Review the release plan',
  );
  expect(defaultConversationTitle('测试 v1.3。')).toBe('测试 v1.3。');
  expect(defaultConversationTitle('Hi! Review the release plan. ' + instructions)).toBe(
    'Hi! Review the release plan.',
  );
  expect(defaultConversationTitle('a'.repeat(62) + '👩‍🔬' + 'x'.repeat(10))).toBe(
    'a'.repeat(62) + '…',
  );
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of directories.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-navigation-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function fixture() {
  const path = mkdtempSync(join(tmpdir(), 'horae-navigation-'));
  directories.push(path);
  const store = new Store(path);
  stores.push(store);
  const artifacts = new ArtifactStore(path);
  const owner = {
    id: 'test-navigation-owner',
    epoch: store.claimOwner('test-navigation-owner', Date.now(), 60000),
  };
  const authority = new NavigationAuthority(store, artifacts, owner);
  const now = new Date().toISOString();
  const task = {
    id: 'task-a',
    title: 'Original goal',
    mode: 'coding',
    revision: 9,
    contractVersion: 3,
    inputVersion: 4,
    ownerEpoch: 2,
    authorizationVersion: 5,
    status: 'RUNNING',
    stopReason: null,
    budgetLimit: 1000,
    budgetUnit: 'microUSD',
    spent: 11,
    allowedCapabilities: ['model.generate'],
    createdAt: now,
    updatedAt: now,
  };
  store.putRecord('task', task.id, task);
  store.putRecord('user-root', task.id, { taskId: task.id, goal: 'Original goal' });
  store.putRecord('user-run', 'run-a', {
    id: 'run-a',
    taskId: task.id,
    state: 'ACTIVE',
    maxSteps: 10,
  });
  store.putRecord('connection', 'model-a', {
    id: 'model-a',
    label: 'Model A',
    provider: 'openai',
    model: 'offline-a',
    revision: 1,
    credentialRef: '3af48352-78e8-4f09-8891-453991d37d70',
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 1, denominator: 1 };
  const model: RunPresetInput['primary'] = {
    connectionId: 'model-a',
    connectionRevision: 1,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'price-a',
      revision: 1,
      provider: 'openai',
      model: 'offline-a',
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
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 1000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline navigation test, not provider tariff',
      },
    },
  };
  const preset: RunPresetInput = {
    id: 'preset-a',
    name: 'Daily work',
    mode: 'coding',
    primary: model,
    budgetMicroUsd: 1000,
    maxSteps: 20,
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
    collaboration: { kind: 'SINGLE' },
  };
  return { store, artifacts, authority, task, preset };
}
describe('persistent navigation authority', () => {
  it('organizes conversations and projects without changing execution or authority', () => {
    const { store, authority, task } = fixture(),
      beforeTask = store.getRecord('task', task.id),
      beforeRun = store.getRecord('user-run', 'run-a');
    const project = authority.projectCreate({
      id: 'project-a',
      name: 'Research',
      roots: [{ id: 'one', path: 'E:\\NotImported', label: 'Organizational reference' }],
      primaryRootId: 'one',
    });
    const conversation = authority.conversationUpdate({
      taskId: task.id,
      expectedRevision: 1,
      title: 'Renamed chat',
      pinned: true,
      archived: true,
      projectId: project.id,
    });
    expect(conversation.revision).toBe(2);
    const renamed = authority.conversationUpdate({
      action: 'rename',
      taskId: task.id,
      title: '复'.repeat(512),
    });
    expect(renamed).toMatchObject({
      ...conversation,
      title: '复'.repeat(512),
      revision: 3,
      updatedAt: expect.any(String),
    });
    expect(
      authority.conversationUpdate({ action: 'rename', taskId: task.id, title: renamed.title }),
    ).toEqual(renamed);
    expect(authority.list({}).conversations).toHaveLength(0);
    expect(authority.list({ includeArchived: true }).conversations[0]?.title).toBe(renamed.title);
    expect(store.getRecord('task', task.id)).toEqual(beforeTask);
    expect(store.getRecord('user-run', 'run-a')).toEqual(beforeRun);
    expect(store.listRecords('operation')).toEqual([]);
    expect(store.listRecords('user-project-grant')).toEqual([]);
    expect(() =>
      authority.conversationUpdate({ taskId: task.id, expectedRevision: 1, pinned: false }),
    ).toThrow(/changed/);
    authority.projectDelete({ projectId: project.id, expectedRevision: 1 });
    expect(authority.list({ includeArchived: true }).conversations[0]?.projectId).toBeNull();
    expect(store.getRecord('task', task.id)).toEqual(beforeTask);
  });
  it('validates primary roots and only accepts already registered snapshots', () => {
    const { authority, store } = fixture();
    expect(() =>
      authority.projectCreate({
        id: 'bad',
        name: 'bad',
        roots: [{ id: 'one', path: 'E:\\one', label: 'one' }],
        primaryRootId: null,
      }),
    ).toThrow(/primary/);
    expect(() =>
      authority.projectCreate({
        id: 'bad',
        name: 'bad',
        roots: [{ id: 'one', path: 'relative', label: 'one' }],
        primaryRootId: 'one',
      }),
    ).toThrow(/absolute/);
    expect(() =>
      authority.projectCreate({
        id: 'bad',
        name: 'bad',
        roots: [{ id: 'one', path: 'E:\\one', label: 'one', snapshotId: 'unknown' }],
        primaryRootId: 'one',
      }),
    ).toThrow();
    store.putRecord('project-snapshot', 'snap-one', {
      id: 'snap-one',
      label: 'registered',
      manifestHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      fileCount: 0,
      totalBytes: 0,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
    expect(
      authority.projectCreate({
        id: 'okay',
        name: 'okay',
        roots: [{ id: 'one', path: 'E:\\one', label: 'one', snapshotId: 'snap-one' }],
        primaryRootId: 'one',
      }).roots[0]?.snapshotId,
    ).toBe('snap-one');
    expect(store.listRecords('user-project-grant')).toEqual([]);
  });
  it('never overwrites another task when deleting a project with a misbound membership', () => {
    const { store, authority, task } = fixture();
    const project = authority.projectCreate({
      id: 'deleted-project',
      name: 'Archived',
      roots: [],
      primaryRootId: null,
    });
    const original = authority.conversationUpdate({
      taskId: task.id,
      expectedRevision: 1,
      title: 'Keep this title',
    });
    const foreign = { ...original, projectId: project.id, title: 'Foreign title' };
    store.putRecord('navigation-conversation', 'misbound', foreign);
    authority.projectDelete({ projectId: project.id, expectedRevision: project.revision });
    expect(store.getRecord('navigation-conversation', task.id)).toEqual(original);
    expect(store.getRecord('navigation-conversation', 'misbound')).toEqual(foreign);
    store.putRecord('navigation-conversation', task.id, { ...original, taskId: 'misbound' });
    expect(() =>
      authority.conversationUpdate({ action: 'rename', taskId: task.id, title: 'Write' }),
    ).toThrow(expect.objectContaining({ code: 'NAVIGATION_IDENTITY_CONFLICT' }));
    expect(authority.list({}).conversations.find((c) => c.taskId === task.id)?.title).toBe(
      task.title,
    );
  });
  it('freezes exact immutable preset versions without credential references', () => {
    const { authority, artifacts, preset, store } = fixture(),
      first = authority.presetSave(preset);
    expect(first.primary.modelBinding.connectionRevision).toBe(1);
    expect(first.primary.modelBinding.priceProfileHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(first)).not.toContain('credentialRef');
    expect(JSON.stringify(first)).not.toContain('3af48352');
    expect(JSON.parse(artifacts.read(first.configArtifactHash).toString()).budgetMicroUsd).toBe(
      1000,
    );
    const second = authority.presetSave({
      ...preset,
      expectedRevision: 1,
      name: 'Updated work',
      budgetMicroUsd: 2000,
    });
    expect(second.revision).toBe(2);
    expect(authority.resolvePreset({ presetId: first.id, revision: 1 })).toEqual(first);
    expect(() => authority.resolvePreset({ presetId: first.id })).toThrow();
    authority.attachTask('task-a', { presetId: first.id, presetRevision: 1 });
    authority.preferencesUpdate({ expectedRevision: 1, defaultPresetId: first.id });
    authority.presetDelete({ presetId: first.id, expectedRevision: 2 });
    expect(authority.list({}).presets).toEqual([]);
    expect(authority.list({}).preferences.defaultPresetId).toBeNull();
    expect(authority.resolvePreset({ presetId: first.id, revision: 1 })).toEqual(first);
    expect(authority.list({}).conversations[0]?.presetRevision).toBe(1);
    expect(store.listRecords('operation')).toEqual([]);
  });
  it('freezes cluster role models and rejects mismatched strategy or stale connections', () => {
    const { authority, preset } = fixture();
    const cluster = {
      strategy: 'ULTRA',
      roles: [
        {
          id: 'reviewer',
          label: 'Critic',
          model: preset.primary,
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxScopes: 4,
      maxDepth: 1,
      maxTurnsPerScope: 8,
      providerConcurrency: { openai: 2, anthropic: 1, google: 1 },
      protectedRootTurns: 1,
    } as const;
    const result = authority.presetSave({ ...preset, collaboration: { kind: 'ULTRA', cluster } });
    expect(result.collaboration.kind).toBe('ULTRA');
    if (result.collaboration.kind === 'ULTRA')
      expect(result.collaboration.cluster.roles[0]?.slot.modelBinding.model).toBe('offline-a');
    expect(() =>
      authority.presetSave({ ...preset, id: 'bad', collaboration: { kind: 'DELEGATED', cluster } }),
    ).toThrow(/strategies/);
    expect(() =>
      authority.presetSave({
        ...preset,
        id: 'stale',
        primary: { ...preset.primary, connectionRevision: 2 },
      }),
    ).toThrow(/changed/);
    expect(() =>
      authority.presetSave({
        ...preset,
        id: 'bad-price',
        primary: {
          ...preset.primary,
          priceProfile: { ...preset.primary.priceProfile, model: 'other' },
        },
      }),
    ).toThrow(/match/);
  });
  it('retains organization and frozen preset history across a real store reopen', () => {
    const { authority, preset, store } = fixture();
    authority.presetSave(preset);
    authority.conversationUpdate({ taskId: 'task-a', expectedRevision: 1, pinned: true });
    const path = store.dataDir;
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new Store(path);
    stores.push(reopened);
    const navigation = new NavigationAuthority(reopened, new ArtifactStore(path));
    expect(navigation.list({}).conversations[0]?.pinned).toBe(true);
    expect(
      navigation.resolvePreset({ presetId: 'preset-a', revision: 1 }).primary.modelBinding.model,
    ).toBe('offline-a');
  });
});
