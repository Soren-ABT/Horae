import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, Store, restoreBackup } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import {
  planArtifactRetention,
  isArtifactRetentionPlanCurrent,
} from '../packages/kernel/src/artifact-retention.js';
import { createWorkspaceRevision, executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';

const directories: string[] = [],
  stores: Store[] = [];
function temporary() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-retention-'));
  directories.push(directory);
  return directory;
}
function fixture(directory = temporary()) {
  const store = new Store(directory);
  stores.push(store);
  const artifacts = new ArtifactStore(directory);
  const owner = { id: randomUUID(), epoch: 0 };
  owner.epoch = store.claimOwner(owner.id, Date.now(), 60000);
  const engine = new Engine(store, artifacts, owner);
  const blob = artifacts.put('original source');
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-11-01T00:00:00Z',
    consistency: 'per-file-capture',
    entries: [{ path: 'source.txt', artifactHash: blob.hash, size: blob.size }],
    totalBytes: blob.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const manifestHash = artifacts.put(canonicalJson(manifest)).hash;
  const snapshot = {
    id: 'project-a',
    label: 'Source A',
    manifestHash,
    createdAt: manifest.createdAt,
    fileCount: 1,
    totalBytes: blob.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  };
  engine.projectRegister(snapshot);
  const plan = () => planArtifactRetention(store, artifacts);
  return {
    directory,
    store,
    artifacts,
    owner,
    engine,
    blob,
    manifest,
    manifestHash,
    snapshot,
    plan,
  };
}
function retained(plan: ReturnType<typeof planArtifactRetention>) {
  return plan.retained.map((file) => file.hash);
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-retention-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('explicit artifact retention dry-run', () => {
  it('treats user JSON files as content without guessing implementation formats from field names', () => {
    const f = fixture();
    const content = f.artifacts.put(
      '{"version":99,"checkpoint":{"workspaceRevisionHash":"ordinary user data"}}',
    );
    const manifest = {
      ...f.manifest,
      entries: [{ path: 'user.json', artifactHash: content.hash, size: content.size }],
      totalBytes: content.size,
    };
    f.engine.projectRegister({
      ...f.snapshot,
      id: 'json-project',
      manifestHash: f.artifacts.put(canonicalJson(manifest)).hash,
      totalBytes: content.size,
    });
    const plan = f.plan();
    expect(plan.status).toBe('READY');
    expect(plan.blockers).toEqual([]);
    expect(retained(plan)).toContain(content.hash);
  });
  it('finds a real orphan while keeping a shared registered project and changing no data', () => {
    const f = fixture();
    f.engine.projectRegister({ ...f.snapshot, id: 'project-b', label: 'Source B' });
    const orphan = f.artifacts.put('not published into any root');
    const records = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const files = readdirSync(f.artifacts.directory);
    const plan = f.plan();
    expect(plan.status).toBe('READY');
    expect(plan.blockers).toEqual([]);
    expect(plan.canDelete).toBe(false);
    expect(plan.orphanCandidates).toEqual([{ hash: orphan.hash, bytes: orphan.size }]);
    expect(retained(plan)).toEqual(expect.arrayContaining([f.manifestHash, f.blob.hash]));
    expect(plan.retained.find((file) => file.hash === f.manifestHash)!.sources.join(' ')).toContain(
      'project-b',
    );
    expect(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(records);
    expect(readdirSync(f.artifacts.directory)).toEqual(files);
    expect(isArtifactRetentionPlanCurrent(f.store, f.artifacts, plan)).toBe(true);
  });

  it('walks real workspace parent revisions and protects both historical and current content', () => {
    const f = fixture();
    const initial = createWorkspaceRevision(f.directory, 'work-a', f.snapshot);
    const edited = executeWorkspaceTool(f.directory, initial.revisionHash, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: initial.revisionHash,
        edits: [
          { op: 'write', path: 'source.txt', expectedHash: f.blob.hash, content: 'new source' },
        ],
      },
    });
    expect(edited.payload.kind).toBe('edit');
    if (edited.payload.kind !== 'edit') throw new Error('MISSING_EDIT');
    f.store.putRecord('user-workspace', 'task-a', {
      id: 'work-a',
      taskId: 'task-a',
      baseSnapshotId: f.snapshot.id,
      baseManifestHash: f.manifestHash,
      revisionHash: edited.payload.nextRevisionHash,
      initialRevisionHash: initial.revisionHash,
      sequence: 1,
      state: 'REVOKED',
      authorizationVersion: 2,
      writtenBytesUsed: 10,
      writtenBytesReserved: 0,
      review: null,
    });
    const orphan = f.artifacts.put('unreferenced workspace attempt');
    const plan = f.plan();
    expect(plan.blockers).toEqual([]);
    expect(retained(plan)).toEqual(
      expect.arrayContaining([
        initial.revisionHash,
        edited.payload.nextRevisionHash,
        f.blob.hash,
        f.artifacts.put('new source').hash,
      ]),
    );
    expect(plan.orphanCandidates.map((file) => file.hash)).toEqual([orphan.hash]);
  });

  it('preserves immutable preset versions and their events after the head is deleted', () => {
    const f = fixture();
    f.store.putRecord('connection', 'model-a', {
      id: 'model-a',
      revision: 1,
      label: 'Offline',
      provider: 'openai',
      model: 'offline',
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
    const nav = new NavigationAuthority(f.store, f.artifacts, f.owner);
    const rate = { numerator: 0, denominator: 1 };
    const input = {
      id: 'preset-a',
      name: 'First',
      mode: 'general',
      primary: {
        connectionId: 'model-a',
        connectionRevision: 1,
        maxOutputTokens: 10,
        priceProfile: {
          id: 'p',
          revision: 1,
          provider: 'openai',
          model: 'offline',
          usageProfile: 'openai-responses-text-v1',
          currency: 'USD',
          unit: 'microUSD',
          requestShape: 'text-single-standard-no-tools-v1',
          rates: {
            input: rate,
            output: rate,
            cachedInput: rate,
            cacheWriteShort: rate,
            cacheWriteLong: rate,
          },
          fixedRequestMicroUsd: 0,
          inputTokenCeiling: 1000,
          outputTokenCeiling: 10,
          provenance: { kind: 'user-configured', reference: 'Offline fixture' },
        },
      },
      budgetMicroUsd: 10,
      maxSteps: 2,
      permissions: { workspaceEdits: false },
      approvalMode: 'ASK',
      collaboration: { kind: 'SINGLE' },
    };
    const first = nav.presetSave(input),
      second = nav.presetSave({ ...input, expectedRevision: 1, name: 'Second' });
    nav.presetDelete({ presetId: 'preset-a', expectedRevision: 2 });
    const orphan = f.artifacts.put('abandoned preset draft');
    const plan = f.plan();
    expect(plan.blockers).toEqual([]);
    expect(retained(plan)).toEqual(
      expect.arrayContaining([first.configArtifactHash, second.configArtifactHash]),
    );
    expect(plan.orphanCandidates.map((file) => file.hash)).toEqual([orphan.hash]);
  });

  it.each(['UNKNOWN', 'RELEASED'] as const)(
    'retains network evidence and blocks a %s execution window',
    (state) => {
      const f = fixture(),
        body = f.artifacts.put('network evidence');
      const result = {
        id: 'net-old',
        taskId: 'task-a',
        url: 'https://example.test',
        finalUrl: 'https://example.test',
        status: 200,
        contentType: 'text/plain',
        bytes: body.size,
        artifactHash: body.hash,
        redirects: [],
        fetchedAt: '2026-11-11',
        createdAt: '2026-11-11',
      };
      f.store.putRecord('net-fetch', result.id, result);
      f.store.putRecord('net-fetch-attempt', 'net-current', {
        version: 1,
        id: 'net-current',
        taskId: 'task-a',
        inputHash: '0'.repeat(64),
        request: { url: 'https://example.test' },
        domains: ['example.test'],
        inputVersion: 1,
        contractVersion: 1,
        authorizationVersion: 1,
        ownerEpoch: 1,
        state,
        dispatchToken: randomUUID(),
        processOwnerEpoch: 1,
        settlementHash: null,
        reason: null,
        result: null,
        createdAt: '2026-11-11',
        updatedAt: '2026-11-11',
      });
      f.artifacts.put('not yet committed effect body');
      const plan = f.plan();
      expect(plan.status).toBe('BLOCKED');
      expect(plan.orphanCandidates).toEqual([]);
      expect(retained(plan)).toContain(body.hash);
      expect(plan.blockers.some((item) => item.code === `UNSETTLED_NETWORK:${state}`)).toBe(true);
      expect(f.store.getRecord<{ state: string }>('net-fetch-attempt', 'net-current')!.state).toBe(
        state,
      );
    },
  );

  it('keeps checkpoint, historical evidence, receipt and event references without certifying unknown domains', () => {
    const f = fixture(),
      historical = f.artifacts.put('historical accepted evidence');
    const state = f.artifacts.put(
      canonicalJson({
        task: null,
        state: null,
        run: null,
        workspace: null,
        resources: null,
        runtime: null,
        scopes: [],
      }),
    );
    const material = f.artifacts.put(
      canonicalJson([
        { kind: 'future-memory-version', id: 'old', value: { version: historical.hash } },
      ]),
    );
    const checkpoint = {
      version: 2,
      materialStateHash: material.hash,
      taskId: 'task-a',
      sourceDirectory: f.directory,
      taskRevision: 1,
      inputVersion: 1,
      authorizationVersion: 1,
      contractVersion: 1,
      stateHash: state.hash,
      operationIds: [],
      toolIds: [],
      jobIds: [],
      memories: [],
      eventCutoff: 0,
    };
    const checkpointHash = f.artifacts.put(canonicalJson(checkpoint)).hash;
    f.store.putRecord('memory-evaluation-checkpoint', checkpointHash, checkpoint);
    f.store.putReceipt('history-receipt', 'command-hash', { address: historical.hash });
    f.store.appendEvent({
      taskId: 'task-a',
      type: 'FutureHistory',
      payload: { arbitraryName: historical.hash },
    });
    const plan = f.plan();
    expect(plan.status).toBe('BLOCKED');
    expect(plan.orphanCandidates).toEqual([]);
    expect(retained(plan)).toEqual(
      expect.arrayContaining([checkpointHash, material.hash, state.hash, historical.hash]),
    );
    expect(plan.blockers.some((item) => item.code.includes('future-memory-version'))).toBe(true);
    expect(plan.blockers.some((item) => item.code === 'UNSUPPORTED_RECEIPT_RESULT')).toBe(true);
  });

  it.each([
    'unknown-kind',
    'unknown-version',
    'missing-child',
    'corrupt-child',
    'temporary',
  ] as const)('withholds candidates for %s and preserves existing references', (fault) => {
    const f = fixture();
    f.artifacts.put('orphan not authorized for deletion');
    if (fault === 'unknown-kind')
      f.store.putRecord('future-root', 'future', { oddFieldName: f.manifestHash });
    if (fault === 'unknown-version') {
      const future = f.artifacts.put(canonicalJson({ ...f.manifest, version: 99 }));
      f.store.putRecord('project-snapshot', f.snapshot.id, {
        ...f.snapshot,
        manifestHash: future.hash,
      });
    }
    if (fault === 'missing-child') rmSync(f.artifacts.pathFor(f.blob.hash));
    if (fault === 'corrupt-child') writeFileSync(f.artifacts.pathFor(f.blob.hash), 'tampered');
    if (fault === 'temporary')
      writeFileSync(join(f.artifacts.directory, '.tmp-interrupted'), 'partial publication');
    const plan = f.plan();
    expect(plan.status).toBe('BLOCKED');
    expect(plan.orphanCandidates).toEqual([]);
    expect(plan.canDelete).toBe(false);
    expect(plan.blockers.length).toBeGreaterThan(0);
    expect(retained(plan)).toContain(f.blob.hash);
  });

  it('invalidates a plan after root writes, heartbeats or newly published artifacts', () => {
    const f = fixture();
    const first = f.plan();
    f.engine.projectRegister({ ...f.snapshot, id: 'project-b' });
    expect(isArtifactRetentionPlanCurrent(f.store, f.artifacts, first)).toBe(false);
    const second = f.plan();
    f.store.heartbeat(f.owner.id, f.owner.epoch, Date.now() + 1, 60000);
    expect(isArtifactRetentionPlanCurrent(f.store, f.artifacts, second)).toBe(false);
    const third = f.plan();
    f.artifacts.put('put completed before reference commit');
    expect(isArtifactRetentionPlanCurrent(f.store, f.artifacts, third)).toBe(false);
  });

  it('reports a mid-scan write as stale and suppresses its earlier candidate list', () => {
    const f = fixture(),
      orphan = f.artifacts.put('newly adopted evidence');
    const read = f.artifacts.read.bind(f.artifacts);
    let changed = false;
    vi.spyOn(f.artifacts, 'read').mockImplementation((hash, ...args) => {
      if (!changed) {
        changed = true;
        f.store.putRecord('future-root', 'adoption', { artifactHash: orphan.hash });
      }
      return read(hash, ...args);
    });
    const plan = f.plan();
    expect(plan.status).toBe('STALE');
    expect(plan.orphanCandidates).toEqual([]);
    expect(plan.blockers.some((item) => item.code === 'SNAPSHOT_CHANGED')).toBe(true);
  });

  it('keeps the same retained graph through a verified backup and new-directory restore', async () => {
    const f = fixture();
    f.artifacts.put('orphan candidate in both copies');
    const before = f.plan();
    const backup = join(temporary(), 'backup');
    await f.store.backup(backup);
    const restored = join(temporary(), 'live');
    restoreBackup(backup, restored);
    const store = new Store(restored);
    stores.push(store);
    const after = planArtifactRetention(store, new ArtifactStore(restored));
    expect(after.status).toBe('READY');
    expect(after.retained).toEqual(before.retained);
    expect(after.orphanCandidates).toEqual(before.orphanCandidates);
  });
});
