import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ProjectSnapshotSummary } from '../packages/contracts/src/project.js';
import {
  QueryProjectFileNamesInputSchema,
  PROJECT_FILE_QUERY_RESPONSE_BYTES,
  type ProjectFileQueryScope,
} from '../packages/contracts/src/project-file-query.js';

const fixtures: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { directory, store } of fixtures.splice(0)) {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-project-name-query-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function fixture(
  paths = Array.from(
    { length: 5000 },
    (_, index) => `src/file-${String(index).padStart(4, '0')}.ts`,
  ),
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-project-name-query-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  fixtures.push({ directory, store });
  const owner = { id: randomUUID(), epoch: 0 };
  owner.epoch = store.claimOwner(owner.id, Date.now(), 60000);
  const engine = new Engine(store, artifacts, owner);
  const navigation = new NavigationAuthority(store, artifacts, owner);
  const body = artifacts.put('needle-only-in-body; this body must not be read by name queries');
  const register = (id: string, names: string[]): ProjectSnapshotSummary => {
    const createdAt = '2026-11-01T00:00:00.000Z';
    const manifest = {
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [...names]
        .sort()
        .map((path) => ({ path, artifactHash: body.hash, size: body.size })),
      totalBytes: names.length * body.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    };
    return engine.projectRegister({
      id,
      label: id,
      createdAt,
      manifestHash: artifacts.put(canonicalJson(manifest)).hash,
      fileCount: names.length,
      totalBytes: manifest.totalBytes,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
  };
  const summary = register('original-snapshot', paths);
  const other = register('other-snapshot', ['other/foreign.txt']);
  const project = navigation.projectCreate({
    id: 'project',
    name: 'Immutable project references',
    roots: [
      { id: 'primary', path: 'E:\\NeverReadOriginal', label: 'Primary', snapshotId: summary.id },
      { id: 'secondary', path: 'E:\\NeverReadOther', label: 'Secondary', snapshotId: other.id },
    ],
    primaryRootId: 'primary',
  });
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'No provider call',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  engine.userCreate('task', {
    mode: 'coding',
    goal: 'Inspect immutable file names without model calls.',
    projectSnapshotId: summary.id,
    connectionId: 'offline',
    connectionRevision: 1,
    budgetMicroUsd: 100,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 1000,
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Metadata-only test, no API call' },
    },
  });
  const navigationScope: ProjectFileQueryScope = {
    kind: 'navigation',
    projectId: project.id,
    projectRevision: project.revision,
    rootId: 'primary',
    snapshotId: summary.id,
    manifestHash: summary.manifestHash,
  };
  const taskScope: ProjectFileQueryScope = {
    kind: 'task',
    taskId: 'task',
    snapshotId: summary.id,
    manifestHash: summary.manifestHash,
  };
  return {
    store,
    artifacts,
    engine,
    navigation,
    summary,
    other,
    project,
    navigationScope,
    taskScope,
    register,
    body,
  };
}

describe('actor-owned immutable project file-name search', () => {
  it('searches all 5000 manifest paths and paginates matches beyond the first fifty', () => {
    const f = fixture();
    const first = f.engine.queryProjectFileNames({ scope: f.navigationScope, limit: 50 });
    expect(first.total).toBe(5000);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]!.path).toBe('src/file-0000.ts');
    const second = f.engine.queryProjectFileNames({
      scope: f.navigationScope,
      limit: 25,
      cursor: first.nextCursor!,
    });
    expect(second.items[0]!.path).toBe('src/file-0050.ts');
    expect(second.nextCursor!.offset).toBe(75);
    const last = f.engine.queryProjectFileNames({
      scope: f.navigationScope,
      query: 'SRC/FILE-4999.TS',
    });
    expect(last.total).toBe(1);
    expect(last.items[0]).toEqual({
      path: 'src/file-4999.ts',
      size: f.body.size,
      artifactHash: f.body.hash,
    });
    expect(last.nextCursor).toBeNull();
    expect(last.scope).toEqual(f.navigationScope);
    expect(last.searchScope).toBe('registered-snapshot-file-paths-only');
  });
  it('reads only the registered manifest, never source paths or file bodies, and does not mutate events or budget', () => {
    const f = fixture(['src/one.ts', 'src/two.md']);
    const before = f.engine.userGet({ taskId: 'task' });
    const events = f.store.events();
    const reads = vi.spyOn(f.artifacts, 'read');
    expect(
      f.engine.queryProjectFileNames({ scope: f.navigationScope, query: 'needle-only-in-body' })
        .items,
    ).toEqual([]);
    expect(f.engine.queryProjectFileNames({ scope: f.taskScope, query: 'two' }).total).toBe(1);
    expect(reads.mock.calls.map(([hash]) => hash)).toEqual([
      f.summary.manifestHash,
      f.summary.manifestHash,
    ]);
    expect(f.engine.userGet({ taskId: 'task' })).toEqual(before);
    expect(f.store.events()).toEqual(events);
    expect(f.store.listRecords('operation')).toEqual([]);
    expect(f.store.listRecords('user-tool-request')).toEqual([]);
  });
  it('rejects stale navigation revisions and primary roots while task snapshot queries survive project changes and removal', () => {
    const f = fixture(['root/original.ts']);
    const before = f.engine.userGet({ taskId: 'task' });
    const updated = f.navigation.projectUpdate({
      projectId: f.project.id,
      expectedRevision: 1,
      primaryRootId: 'secondary',
    });
    expect(() => f.engine.queryProjectFileNames({ scope: f.navigationScope })).toThrow(/changed/);
    expect(() =>
      f.engine.queryProjectFileNames({
        scope: { ...f.navigationScope, projectRevision: updated.revision },
      }),
    ).toThrow(/primary/);
    expect(f.engine.queryProjectFileNames({ scope: f.taskScope }).items[0]!.path).toBe(
      'root/original.ts',
    );
    f.navigation.projectDelete({ projectId: f.project.id, expectedRevision: updated.revision });
    expect(() => f.engine.queryProjectFileNames({ scope: f.navigationScope })).toThrow(/removed/);
    expect(f.engine.queryProjectFileNames({ scope: f.taskScope }).scope).toEqual(f.taskScope);
    expect(f.engine.userGet({ taskId: 'task' })).toEqual(before);
  });
  it('binds cursors to the exact authorized scope and normalized query', () => {
    const f = fixture(['src/one.ts', 'src/two.ts']);
    const first = f.engine.queryProjectFileNames({
      scope: f.navigationScope,
      query: 'SRC/',
      limit: 1,
    });
    expect(
      f.engine.queryProjectFileNames({
        scope: f.navigationScope,
        query: 'src/',
        limit: 2,
        cursor: first.nextCursor!,
      }).items[0]!.path,
    ).toBe('src/two.ts');
    for (const input of [
      { scope: f.taskScope, query: 'src/', cursor: first.nextCursor! },
      { scope: f.navigationScope, query: 'different', cursor: first.nextCursor! },
      { scope: f.navigationScope, query: 'src/', cursor: { ...first.nextCursor!, offset: 3 } },
      {
        scope: f.navigationScope,
        query: 'src/',
        cursor: { ...first.nextCursor!, catalogHash: '0'.repeat(64) },
      },
    ])
      expect(() => f.engine.queryProjectFileNames(input)).toThrow(/search changed/);
  });
  it('rejects foreign snapshots, forged manifest hashes, non-primary roots and unknown user tasks', () => {
    const f = fixture(['original.ts']);
    for (const scope of [
      { ...f.navigationScope, snapshotId: f.other.id, manifestHash: f.other.manifestHash },
      { ...f.navigationScope, manifestHash: f.other.manifestHash },
      {
        ...f.navigationScope,
        rootId: 'secondary',
        snapshotId: f.other.id,
        manifestHash: f.other.manifestHash,
      },
      { ...f.taskScope, snapshotId: f.other.id, manifestHash: f.other.manifestHash },
      { ...f.taskScope, taskId: 'unknown' },
    ])
      expect(() => f.engine.queryProjectFileNames({ scope })).toThrow();
    const project = {
      ...f.project,
      roots: [{ ...f.project.roots[0]!, snapshotId: 'unregistered' }],
    };
    f.store.putRecord('navigation-project', project.id, project);
    expect(() =>
      f.engine.queryProjectFileNames({
        scope: { ...f.navigationScope, snapshotId: 'unregistered' },
      }),
    ).toThrow(/not registered/);
  });
  it('permits local metadata after model access is revoked without regranting capabilities', () => {
    const f = fixture(['original.ts']);
    const current = f.engine.userGet({ taskId: 'task' });
    f.engine.userRevokeProject({
      taskId: 'task',
      expectedRevision: current.view.task.revision,
      expectedAuthorizationVersion: current.view.task.authorizationVersion,
    });
    const before = f.engine.userGet({ taskId: 'task' });
    expect(before.projectGrant!.state).toBe('REVOKED');
    expect(before.view.task.allowedCapabilities).not.toContain('project.read');
    const events = f.store.events();
    expect(f.engine.queryProjectFileNames({ scope: f.taskScope }).total).toBe(1);
    expect(f.engine.userGet({ taskId: 'task' })).toEqual(before);
    expect(f.store.events()).toEqual(events);
  });
  it('does not substitute a working-copy HEAD or change-list for the task imported snapshot', () => {
    const f = fixture(['imported.ts']);
    f.store.putRecord('user-workspace', 'task', {
      id: 'unrelated-working-copy',
      taskId: 'task',
      revisionHash: f.other.manifestHash,
    });
    expect(
      f.engine.queryProjectFileNames({ scope: f.taskScope }).items.map((item) => item.path),
    ).toEqual(['imported.ts']);
  });
  it('fails closed on corrupt manifests and mismatched registry summaries', () => {
    const f = fixture(['original.ts']);
    f.store.putRecord('project-snapshot', f.summary.id, { ...f.summary, fileCount: 2 });
    expect(() => f.engine.queryProjectFileNames({ scope: f.navigationScope })).toThrow(/differs/);
    f.store.putRecord('project-snapshot', f.summary.id, f.summary);
    writeFileSync(f.artifacts.pathFor(f.summary.manifestHash), 'corrupt');
    expect(() => f.engine.queryProjectFileNames({ scope: f.taskScope })).toThrow(
      /ARTIFACT_CORRUPT/,
    );
  });
  it('bounds a page of long Unicode paths below the 128 KiB response cap', () => {
    const prefix = Array.from({ length: 4 }, () => '中'.repeat(80)).join('/');
    const f = fixture(
      Array.from({ length: 51 }, (_, index) => `${prefix}/${String(index).padStart(3, '0')}.md`),
    );
    const page = f.engine.queryProjectFileNames({ scope: f.navigationScope, limit: 50 });
    expect(page.items).toHaveLength(50);
    expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(
      PROJECT_FILE_QUERY_RESPONSE_BYTES,
    );
    expect(
      f.engine.queryProjectFileNames({ scope: f.navigationScope, cursor: page.nextCursor! }).items,
    ).toHaveLength(1);
  });
  it('strictly rejects missing scope identities and caller-controlled paths or oversized limits', () => {
    const f = fixture(['original.ts']);
    for (const input of [
      { scope: f.navigationScope, limit: 51 },
      { scope: f.navigationScope, limit: 0 },
      { scope: f.navigationScope, query: 'q'.repeat(257) },
      { scope: { ...f.navigationScope, sourceRoot: 'E:\\Escape' } },
      { scope: { kind: 'task', taskId: 'task' } },
      { scope: f.taskScope, cursor: { catalogHash: 'a'.repeat(64), offset: 5001 } },
      { scope: f.taskScope, path: '../escape' },
    ])
      expect(QueryProjectFileNamesInputSchema.safeParse(input).success).toBe(false);
  });
});
