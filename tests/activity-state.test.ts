import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { loadProjectManifest } from '../packages/projects/src/index.js';
import { createWorkspaceRevision } from '../packages/workspaces/src/index.js';
import { WorkspaceToolResultSchema } from '../packages/contracts/src/workspace.js';
import { ActivityAuthority, activityKind } from '../packages/kernel/src/activity-state.js';
import { ActivityEntrySchema, ListActivityViewSchema } from '../packages/contracts/src/activity.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';

/**
 * The activity stream is derived from receipts, so these tests are about the two
 * things a derivation gets wrong: claiming a duration it never measured, and
 * describing files for a call that changed nothing.
 */

const opened: { store: Store; directory: string }[] = [];
afterEach(() => {
  for (const { store, directory } of opened.splice(0)) {
    store.close();
    rmSync(resolve(directory), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function environment() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-activity-'));
  const store = new Store(directory);
  opened.push({ store, directory });
  const artifacts = new ArtifactStore(directory);
  const authority = new ActivityAuthority(store, { read: (hash) => artifacts.read(hash) });
  return { store, artifacts, directory, authority };
}

function request(overrides: Partial<UserToolRequest> & { id: string }): UserToolRequest {
  return {
    taskId: 'task-1',
    sourceTurnId: 'turn-1',
    sourceOperationId: 'op-1',
    sourceProposalHash: 'a'.repeat(64),
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    snapshotId: 'snapshot',
    manifestHash: 'b'.repeat(64),
    capabilityManifestHash: 'c'.repeat(64),
    call: { name: 'project.list', arguments: {} } as UserToolRequest['call'],
    argsHash: 'd'.repeat(64),
    state: 'SUCCEEDED',
    reason: null,
    attemptId: 'attempt',
    attempt: 1,
    resultBytesReserved: 0,
    scannedBytesReserved: 0,
    resultArtifactHash: null,
    receiptArtifactHash: null,
    resultStatus: 'OK',
    consumedByTurn: null,
    ...overrides,
  } as UserToolRequest;
}

it('finds activity for an old transcript page before applying the result limit', () => {
  const env = environment();
  const old = request({
    id: 'old-read',
    sourceTurnId: 'old-turn',
    dispatchedAt: '2026-10-01T10:00:00.000Z',
  });
  env.store.putRecord('user-tool-request', old.id, old);
  for (let index = 0; index < 55; index++) {
    const recent = request({
      id: 'recent-' + index,
      sourceTurnId: 'recent-turn',
      dispatchedAt: '2026-10-02T10:00:00.000Z',
    });
    env.store.putRecord('user-tool-request', recent.id, recent);
  }
  expect(
    env.authority.list({ taskId: old.taskId }).entries.some((entry) => entry.id === old.id),
  ).toBe(false);
  const historical = env.authority.list({ taskId: old.taskId, turnIds: ['old-turn'] });
  expect(historical.entries.map((entry) => entry.id)).toEqual([old.id]);
  expect(historical.total).toBe(1);
  expect(env.authority.list({ taskId: 'another-task', turnIds: ['old-turn'] }).total).toBe(0);
});

it('keeps queued, dispatched and recovery states distinct even outside the visible activity page', () => {
  const env = environment();
  for (const state of ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED', 'SUCCEEDED'] as const) {
    env.store.putRecord('user-tool-request', state, request({ id: state, state }));
  }
  const all = env.authority.list({ taskId: 'task-1' });
  expect(all.running).toBe(3);
  expect(all.pendingCounts).toEqual({ QUEUED: 1, DISPATCHED: 1, RECOVERY_REQUIRED: 1 });
  for (const item of all.entries) {
    if (item.id === 'SUCCEEDED') {
      expect(item.status).toBe('OK');
      expect(item.pendingState).toBeUndefined();
    } else expect(item).toMatchObject({ status: 'RUNNING', pendingState: item.id });
  }
  expect(env.authority.list({ taskId: 'task-1', limit: 1 })).toMatchObject({
    total: 4,
    running: 3,
    pendingCounts: all.pendingCounts,
  });
  const current = all.entries.find((item) => item.id === 'QUEUED')!;
  const { pendingState: _, ...legacy } = current;
  expect(
    ListActivityViewSchema.safeParse({ taskId: 'task-1', entries: [legacy], total: 1, running: 1 })
      .success,
  ).toBe(true);
  expect(ActivityEntrySchema.safeParse({ ...current, status: 'OK' }).success).toBe(false);
});

describe('activity stream', () => {
  it('maps capability names to the kinds a reader recognises', () => {
    expect(activityKind('workspace.edit')).toBe('file-edit');
    expect(activityKind('workspace.run')).toBe('command');
    expect(activityKind('objects.transform')).toBe('command');
    expect(activityKind('workspace.search')).toBe('search');
    expect(activityKind('research.read')).toBe('tool');
  });

  it('reports a measured duration only when both ends were recorded', () => {
    const env = environment();
    env.store.putRecord(
      'user-tool-request',
      'r1',
      request({
        id: 'r1',
        dispatchedAt: '2026-11-07T00:00:00.000Z',
        settledAt: '2026-11-07T00:01:10.000Z',
      }),
    );
    // A record written before timing existed must not become "0 ms".
    env.store.putRecord('user-tool-request', 'r2', request({ id: 'r2' }));
    const view = env.authority.list({ taskId: 'task-1' });
    expect(view.total).toBe(2);
    const timed = view.entries.find((entry) => entry.id === 'r1')!;
    expect(timed.durationMs).toBe(70_000);
    const untimed = view.entries.find((entry) => entry.id === 'r2')!;
    expect(untimed.durationMs).toBeNull();
    expect(untimed.startedAt).toBeNull();
  });

  it('keeps a refusal distinct from a failure', () => {
    const env = environment();
    env.store.putRecord(
      'user-tool-request',
      'denied',
      request({
        id: 'denied',
        state: 'FAILED',
        resultStatus: 'INVALID_REQUEST',
        reason: 'SANDBOX_DENIED',
      }),
    );
    env.store.putRecord(
      'user-tool-request',
      'failed',
      request({ id: 'failed', state: 'FAILED', resultStatus: 'ERROR', reason: 'HOST_EXEC_FAILED' }),
    );
    env.store.putRecord(
      'user-tool-request',
      'running',
      request({ id: 'running', state: 'DISPATCHED', resultStatus: null }),
    );
    const view = env.authority.list({ taskId: 'task-1' });
    const status = (id: string) => view.entries.find((entry) => entry.id === id)!.status;
    expect(status('denied')).toBe('DENIED');
    expect(status('failed')).toBe('FAILED');
    expect(status('running')).toBe('RUNNING');
    expect(view.running).toBe(1);
  });

  it('describes the files a successful edit actually produced', () => {
    const env = environment();
    const createdAt = '2026-11-07T00:00:00.000Z';
    const put = (content: string) => env.artifacts.put(content);
    const entry = (path: string, content: string) => {
      const artifact = put(content);
      return { path, artifactHash: artifact.hash, size: artifact.size };
    };
    const manifest = (entries: ReturnType<typeof entry>[]) =>
      put(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt,
          consistency: 'per-file-capture',
          entries,
          totalBytes: entries.reduce((sum, item) => sum + item.size, 0),
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      );
    const first = entry('src/main.ts', 'a\n');
    const base = createWorkspaceRevision(env.directory, 'ws-1', {
      id: 'ws-1',
      label: 'workspace',
      manifestHash: manifest([first]).hash,
      createdAt,
      fileCount: 1,
      totalBytes: first.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
    const before = loadProjectManifest(env.directory, base.revision.project);
    const second = entry('src/main.ts', 'a\nb\n');
    const produced = manifest([second]);
    const next = {
      ...base.revision,
      parentRevisionHash: base.revisionHash,
      sequence: 1,
      project: { ...base.revision.project, manifestHash: produced.hash, totalBytes: second.size },
      changes: [
        {
          path: 'src/main.ts',
          beforeHash: before.entries[0]!.artifactHash,
          afterHash: second.artifactHash,
        },
      ],
    };
    const nextHash = env.artifacts.put(canonicalJson(next)).hash;
    const result = WorkspaceToolResultSchema.parse({
      snapshotId: 'ws-1',
      manifestHash: produced.hash,
      workspaceId: 'ws-1',
      revisionHash: base.revisionHash,
      status: 'OK',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      sourceRefs: [],
      scannedBytes: 0,
      payload: {
        kind: 'edit',
        nextRevisionHash: nextHash,
        changes: next.changes,
        writtenBytes: second.size,
      },
    });
    const resultArtifact = env.artifacts.put(canonicalJson(result));
    env.store.putRecord(
      'user-tool-request',
      'edit',
      request({
        id: 'edit',
        resultArtifactHash: resultArtifact.hash,
        receiptArtifactHash: 'd'.repeat(64),
        call: {
          name: 'workspace.edit',
          arguments: { expectedRevisionHash: base.revisionHash, edits: [] },
        } as UserToolRequest['call'],
        workspaceId: 'ws-1',
      }),
    );
    const entryView = env.authority.list({ taskId: 'task-1' }).entries[0]!;
    expect(entryView.kind).toBe('file-edit');
    expect(entryView.writeScope).toBe('WORKING_COPY');
    expect(entryView.files).toHaveLength(1);
    expect(entryView.files[0]).toMatchObject({ path: 'src/main.ts', added: 1, removed: 0 });
    const original = env.store.getRecord<UserToolRequest>('user-tool-request', 'edit')!;
    for (const [state, resultStatus, status] of [
      ['SUCCEEDED', 'CONFLICT', 'FAILED'],
      ['SUCCEEDED', 'LIMIT_EXCEEDED', 'FAILED'],
      ['STALE', 'OK', 'STALE'],
    ] as const) {
      env.store.putRecord('user-tool-request', 'edit', { ...original, state, resultStatus });
      expect(env.authority.list({ taskId: 'task-1' }).entries[0]).toMatchObject({
        status,
        files: [],
      });
      expect(env.authority.list({ taskId: 'task-1' }).entries[0]?.writeScope).toBeUndefined();
    }
  });

  it('publishes no files for a call whose receipt is missing or not an edit', () => {
    const env = environment();
    env.store.putRecord(
      'user-tool-request',
      'no-result',
      request({
        id: 'no-result',
        call: { name: 'workspace.edit', arguments: {} } as UserToolRequest['call'],
      }),
    );
    const entry = env.authority.list({ taskId: 'task-1' }).entries[0]!;
    expect(entry.files).toEqual([]);
    expect(entry.status).toBe('UNCONFIRMED');
    // Without a receipt the batch kind is the generic one, not a guessed create.
    expect(entry.kind).toBe('file-edit');
  });

  it('orders newest first and scopes strictly to the task', () => {
    const env = environment();
    env.store.putRecord(
      'user-tool-request',
      'old',
      request({ id: 'old', dispatchedAt: '2026-11-07T00:00:00.000Z' }),
    );
    env.store.putRecord(
      'user-tool-request',
      'new',
      request({ id: 'new', dispatchedAt: '2026-11-07T01:00:00.000Z' }),
    );
    env.store.putRecord('user-tool-request', 'other', request({ id: 'other', taskId: 'task-2' }));
    const view = env.authority.list({ taskId: 'task-1' });
    expect(view.entries.map((entry) => entry.id)).toEqual(['new', 'old']);
    expect(view.total).toBe(2);
    expect(view.entries).toHaveLength(Math.min(2, 50));
  });
});

describe('tool presentation projection', () => {
  it.each(['READ_ALREADY_VISIBLE', 'READ_LOOP_STALLED'])(
    'reports %s as an unexecuted read with no measured duration',
    (reason) => {
      const env = environment();
      env.store.putRecord(
        'user-tool-request',
        'denied',
        request({
          id: 'denied',
          call: {
            name: 'workspace.read',
            arguments: { path: 'a.txt', offsetBytes: 0, maxBytes: 256 },
          },
          state: 'FAILED',
          reason,
          attempt: 0,
          attemptId: null,
          resultStatus: null,
        }),
      );
      const view = env.authority.list({ taskId: 'task-1' });
      expect(view.entries[0]).toMatchObject({ status: 'DENIED', reason, durationMs: null });
    },
  );

  it('presents one recorded call the same way on a live read and on a replay', () => {
    const env = environment();
    const call = {
      name: 'workspace.read',
      arguments: { path: 'docs/AGENTS.md', offsetBytes: 0, maxBytes: 256 },
    } as UserToolRequest['call'];
    env.store.putRecord(
      'user-tool-request',
      'live',
      request({
        id: 'live',
        call,
        dispatchedAt: '2026-11-07T00:00:00.000Z',
        settledAt: '2026-11-07T00:00:02.500Z',
        resultArtifactHash: null,
      }),
    );
    const live = env.authority.list({ taskId: 'task-1' });
    // A second authority over the same store is the replay path: same records,
    // no live state. The rendered row must be byte-identical.
    const replayed = new ActivityAuthority(env.store, {
      read: (hash) => env.artifacts.read(hash),
    }).list({ taskId: 'task-1' });
    expect(canonicalJson(replayed)).toBe(canonicalJson(live));
    expect(live.entries[0]).toMatchObject({
      tool: 'workspace.read',
      kind: 'tool',
      target: 'docs/AGENTS.md',
      durationMs: 2_500,
    });
  });

  it('derives the row kind from the tool registry, not from the caller', () => {
    const env = environment();
    env.store.putRecord(
      'user-tool-request',
      'search',
      request({
        id: 'search',
        call: {
          name: 'knowledge.search',
          arguments: { query: 'eigenvalue', limit: 5 },
        } as UserToolRequest['call'],
      }),
    );
    // A name the registry does not know still renders, as the generic kind.
    env.store.putRecord(
      'user-tool-request',
      'legacy',
      request({
        id: 'legacy',
        call: { name: 'legacy.tool', arguments: {} } as UserToolRequest['call'],
      }),
    );
    const view = env.authority.list({ taskId: 'task-1' });
    const of = (id: string) => view.entries.find((entry) => entry.id === id)!;
    expect(of('search').kind).toBe('search');
    expect(of('search').target).toBe('eigenvalue');
    expect(of('legacy').kind).toBe('tool');
    expect(of('legacy').target).toBeNull();
  });
});
