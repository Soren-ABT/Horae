import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { SaveResourcePreferencesInputSchema } from '../packages/contracts/src/model-resources.js';

const roots: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const entry of roots.splice(0)) {
    entry.store.close();
    if (
      dirname(resolve(entry.dir)) !== resolve(tmpdir()) ||
      !basename(entry.dir).startsWith('horae-conversation-defaults-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(entry.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-conversation-defaults-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  roots.push({ dir, store });
  const model = (id: string, nativeTools: boolean | undefined) => ({
    version: 2,
    id,
    apiConnectionId: 'api',
    model: 'deepseek-flash',
    label: id,
    capabilities: {
      contextTokens: 262144,
      structuredText: true,
      ...(nativeTools === undefined ? {} : { nativeTools }),
    },
    maxOutputTokens: 8192,
    enabled: true,
    revision: 1,
    deleted: false,
    verification: 'VERIFIED',
  });
  store.putRecord('resource-model', 'unset', model('unset', undefined));
  store.putRecord('resource-model', 'explicit-off', model('explicit-off', false));
  store.putRecord('resource-preferences', 'current', {
    strategy: 'SINGLE',
    executorPool: 'LARGE_EXECUTOR',
    pinnedModelEntryId: null,
    extraReview: false,
    reviewRounds: 8,
    autoReasoning: true,
    contextManagement: true,
    limits: { maxCalls: 100, maxSteps: 40, maxActive: 2, maxScopes: 8, maxTurnsPerScope: 16 },
    workspaceEdits: false,
    approvalMode: 'AUTO',
    revision: 7,
  });
  return { store, artifacts, authority: new ModelResourceAuthority(store, artifacts) };
}

describe('conversation defaults migration', () => {
  it('fills missing model capabilities without overwriting saved preferences', () => {
    const { store, authority } = setup();
    authority.ensureConversationDefaults();
    const unset = store.getRecord<{ capabilities: { nativeTools?: boolean } }>(
      'resource-model',
      'unset',
    )!;
    const off = store.getRecord<{ capabilities: { nativeTools?: boolean } }>(
      'resource-model',
      'explicit-off',
    )!;
    expect(unset.capabilities.nativeTools).toBe(true);
    expect(off.capabilities.nativeTools).toBe(false);
    expect(
      store.getRecord<{ workspaceEdits: boolean }>('resource-preferences', 'current'),
    ).toMatchObject({ workspaceEdits: false, revision: 7 });
    expect(
      store.getRecord('resource-migration', 'workspace-edits-default-on-20261108'),
    ).toBeTruthy();
  });

  it('uses the current default only for a missing preference', () => {
    const { store, authority } = setup();
    const saved = store.getRecord<Record<string, unknown>>('resource-preferences', 'current')!;
    const { workspaceEdits: _, ...legacy } = saved;
    store.putRecord('resource-preferences', 'current', legacy);
    authority.ensureConversationDefaults();
    expect(authority.preferences().workspaceEdits).toBe(
      SaveResourcePreferencesInputSchema.parse({ expectedRevision: 0 }).workspaceEdits,
    );
    expect(store.getRecord('resource-preferences', 'current')).toEqual(legacy);
  });

  it('rolls back model changes when the migration cannot publish its marker', () => {
    const { store, authority } = setup();
    const put = store.putRecord.bind(store);
    const failure = vi.spyOn(store, 'putRecord').mockImplementation((kind, id, value) => {
      if (kind === 'resource-migration') throw new Error('injected marker failure');
      put(kind, id, value);
    });
    expect(() => authority.ensureConversationDefaults()).toThrow('injected marker failure');
    expect(store.getRecord('resource-model', 'unset')).toMatchObject({
      revision: 1,
      capabilities: { structuredText: true },
    });
    expect(
      store.getRecord<{ capabilities: { nativeTools?: boolean } }>('resource-model', 'unset')!
        .capabilities.nativeTools,
    ).toBeUndefined();
    failure.mockRestore();
    authority.ensureConversationDefaults();
    expect(store.getRecord('resource-model', 'unset')).toMatchObject({ revision: 2 });
    authority.ensureConversationDefaults();
    expect(store.getRecord('resource-model', 'unset')).toMatchObject({ revision: 2 });
  });

  it('does not rewrite a choice made after the first run', () => {
    const { store, authority } = setup();
    authority.ensureConversationDefaults();
    store.putRecord('resource-preferences', 'current', {
      ...store.getRecord<Record<string, unknown>>('resource-preferences', 'current')!,
      workspaceEdits: false,
      revision: 9,
    });
    authority.ensureConversationDefaults();
    expect(
      store.getRecord<{ workspaceEdits: boolean }>('resource-preferences', 'current')!
        .workspaceEdits,
    ).toBe(false);
  });
});
