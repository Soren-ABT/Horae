import { it, expect } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import type { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { Store, ArtifactStore, verifyBackup } from '../packages/storage/src/index.js';
import { canonicalJson, type TaskView } from '../packages/contracts/src/index.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { collectArtifacts } from '../packages/kernel/src/artifact-collection.js';
import { PROJECT_POLICY_VERSION } from '../packages/contracts/src/project.js';

it('certifies actual actor control receipts for catalog, navigation and first-send before real offline collection', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-gc-actor-')),
    dataDir = join(directory, 'data');
  let client: KernelClient | undefined;
  let store: Store | undefined, artifacts: ArtifactStore | undefined;
  const identity = (input: unknown) => ({
    id: randomUUID(),
    hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
  });
  try {
    client = await KernelClient.open(dataDir);
    const resources = async (operation: string, input?: unknown) =>
      client!.request('resources.command', {
        operation,
        input,
        control: identity({ operation, input: input ?? null }),
      });
    const mutate = async <T>(kind: string, input: unknown) =>
      client!.request<{ result: T; applied: boolean }>(kind, {
        ...identity({ kind, input }),
        input,
      });
    await resources('initialize');
    await resources('api.save', {
      expectedRevision: null,
      record: {
        version: 2,
        id: 'actor-api',
        revision: 1,
        label: 'Offline actor',
        provider: 'openai',
        endpoint: 'https://offline.invalid/v1',
        credentialRef: randomUUID(),
        credentialGeneration: 1,
        quotaGroupId: 'actor-offline',
        quota: { concurrency: 2 },
        enabled: true,
        deleted: false,
      },
    });
    await resources('model.save', {
      id: 'actor-model',
      apiConnectionId: 'actor-api',
      model: 'offline-model',
      maxOutputTokens: 100,
    });
    await resources('pool.save', {
      role: 'LARGE_EXECUTOR',
      expectedRevision: 0,
      members: [{ modelEntryId: 'actor-model' }],
      defaultModelEntryId: 'actor-model',
    });
    await resources('preferences.save', {
      expectedRevision: 0,
      contextManagement: false,
      autoReasoning: false,
      workspaceEdits: false,
    });
    await mutate('control.navigationProjectCreate', {
      id: 'actor-project',
      name: 'Actor project',
      roots: [],
      primaryRootId: null,
    });
    await mutate('control.navigationProjectUpdate', {
      projectId: 'actor-project',
      expectedRevision: 1,
      name: 'Renamed actor project',
    });
    await mutate('control.navigationPreferencesUpdate', {
      expectedRevision: 1,
      defaultPresetId: null,
    });
    await client.request('execution.location', {
      action: 'store',
      expectedRevision: null,
      credentialRef: null,
      config: {
        id: 'remote-retention-fixture',
        label: 'Remote provenance',
        backend: {
          kind: 'wsl',
          distribution: 'fixture',
          user: 'developer',
          root: '/home/developer/work',
          spool: '/home/developer/spool',
        },
      },
    });
    const remoteBytes = 'source from approved remote workspace';
    const { hash: remoteFile } = await client.putArtifact(remoteBytes);
    const createdAt = new Date().toISOString();
    const { hash: manifestHash } = await client.putArtifact(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: PROJECT_POLICY_VERSION,
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'source.txt', artifactHash: remoteFile, size: remoteBytes.length }],
        totalBytes: remoteBytes.length,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
    await client.request('execution.locationSnapshot', {
      locationId: 'remote-retention-fixture',
      locationRevision: 1,
      requestId: 'keep-remote-receipt',
      capture: {
        remoteTreeHash: '1'.repeat(64),
        summary: {
          id: 'retained-remote-project',
          label: 'Remote provenance',
          manifestHash,
          createdAt,
          fileCount: 1,
          totalBytes: remoteBytes.length,
          excludedCount: 0,
          partial: false,
          policyVersion: PROJECT_POLICY_VERSION,
        },
      },
    });
    const taskId = randomUUID(),
      opened = await mutate<{ view: TaskView; runId: string }>('control.resourceTaskOpen', {
        requestId: randomUUID(),
        taskId,
        goal: 'Keep an actual first-send control receipt',
        strategy: 'SINGLE',
        autoReasoning: false,
      });
    expect(opened.applied).toBe(true);
    expect(opened.result.view.task.id).toBe(taskId);
    await mutate('control.userPause', {
      taskId,
      expectedRevision: opened.result.view.task.revision,
    });
    await client.close();
    client = undefined;
    store = new Store(dataDir);
    artifacts = new ArtifactStore(dataDir);
    const orphan = artifacts.put('orphan beside actual worker control receipts');
    const receipts = store.db.prepare('SELECT id,hash,json FROM receipts ORDER BY id').all();
    expect(receipts.length).toBeGreaterThanOrEqual(10);
    const report = planArtifactRetention(store, artifacts);
    expect(report.blockers).toEqual([]);
    expect(report.status).toBe('READY');
    expect(report.retained.map(({ hash }) => hash)).toEqual(
      expect.arrayContaining([manifestHash, remoteFile]),
    );
    artifacts.close();
    store.close();
    artifacts = undefined;
    store = undefined;
    const backupDir = join(directory, 'backup');
    const collected = await collectArtifacts({ dataDir, expectedStamp: report.stamp, backupDir });
    expect(collected.artifacts).toBeGreaterThan(0);
    expect(verifyBackup(backupDir).artifacts.map((a) => a.hash)).toContain(orphan.hash);
    const reopened = new Store(dataDir),
      reader = new ArtifactStore(dataDir, { readOnly: true });
    try {
      expect(reader.has(orphan.hash)).toBe(false);
      expect(reopened.db.prepare('SELECT id,hash,json FROM receipts ORDER BY id').all()).toEqual(
        receipts,
      );
    } finally {
      reader.close();
      reopened.close();
    }
  } finally {
    await client?.close();
    artifacts?.close();
    store?.close();
    if (
      dirname(directory) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-gc-actor-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

it('retires pins only after an observed abnormal actor exit and preserves its unexpired owner debt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-gc-actor-')),
    dataDir = join(directory, 'data');
  let client: KernelClient | undefined;
  try {
    client = await KernelClient.open(dataDir, { leaseMs: 60000 });
    await client.putArtifact('unpublished when the actor is terminated');
    const stopped = new Promise<void>((resolve) => client!.onStopped(() => resolve()));
    // A real forced Worker exit does not run its JavaScript exit cleanup reliably.
    await (client as unknown as { worker: Worker }).worker.terminate();
    await stopped;
    expect(readdirSync(join(dataDir, '.horae-writers'))).toEqual([]);
    const store = new Store(dataDir),
      artifacts = new ArtifactStore(dataDir);
    const owner = store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get() as {
      json: string;
    };
    expect(JSON.parse(owner.json).ownerId).not.toBeNull();
    const report = planArtifactRetention(store, artifacts);
    artifacts.close();
    store.close();
    await expect(
      collectArtifacts({
        dataDir,
        expectedStamp: report.stamp,
        backupDir: join(directory, 'backup'),
      }),
    ).rejects.toThrow('GC_REQUIRES_STOPPED_OWNER');
  } finally {
    await client?.close();
    if (
      dirname(directory) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-gc-actor-')
    )
      throw Error('UNSAFE_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
