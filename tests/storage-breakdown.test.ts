import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { StorageUsageAuthority } from '../packages/kernel/src/storage-usage-state.js';
import { STORAGE_SEGMENT_KEYS } from '../packages/contracts/src/storage-breakdown.js';

/**
 * A storage page exists to justify a deletion decision, so its numbers have to be
 * measurements. The two properties under test are the ones a plausible-looking
 * implementation gets wrong: a record counted in two slices, and a slice that is
 * empty only because the classification never looked at it.
 */

const opened: { store: Store; directory: string }[] = [];
afterEach(() => {
  for (const { store, directory } of opened.splice(0)) {
    store.close();
    rmSync(resolve(directory), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function environment(archived: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-storage-'));
  const store = new Store(directory);
  opened.push({ store, directory });
  const artifacts = new ArtifactStore(directory);
  const authority = new StorageUsageAuthority(store, {
    dataDir: directory,
    artifactDirectory: artifacts.directory,
    archivedTasks: () => new Set(archived),
    now: () => '2026-11-07T00:00:00.000Z',
  });
  return { store, artifacts, directory, authority };
}

const segmentOf = (breakdown: ReturnType<StorageUsageAuthority['measure']>, key: string) =>
  breakdown.segments.find((segment) => segment.key === key)!;

describe('storage breakdown', () => {
  it('always reports every slice, in a fixed order, and sums them as the total', () => {
    const { store, authority } = environment();
    store.putRecord('task', 'task-1', { id: 'task-1', title: 'a', taskId: 'task-1' });
    store.putRecord('user-message', 'm1', { taskId: 'task-1', text: 'hello' });
    const measured = authority.read({});
    expect(measured.segments.map((segment) => segment.key)).toEqual([...STORAGE_SEGMENT_KEYS]);
    expect(measured.totalBytes).toBe(
      measured.segments.reduce((sum, segment) => sum + segment.bytes, 0),
    );
    expect(measured.totalBytes).toBeGreaterThan(0);
    expect(measured.counts.records).toBe(2);
  });

  it('files subagent records under the subagent slice even though they carry a task id', () => {
    const { store, authority } = environment();
    store.putRecord('task', 'task-1', { id: 'task-1', title: 'a' });
    store.putRecord('cluster-turn', 'turn-1', { taskId: 'task-1', text: 'x'.repeat(4_000) });
    store.putRecord('reasoning-work-unit', 'unit-1', { taskId: 'task-1' });
    const measured = authority.read({});
    expect(segmentOf(measured, 'subagent').items).toBe(2);
    expect(segmentOf(measured, 'chat').items).toBe(1);
    expect(segmentOf(measured, 'subagent').topKinds).toContain('cluster-turn');
  });

  it('moves an archived conversation out of chat and into archive', () => {
    const { store, authority } = environment(['task-2']);
    store.putRecord('task', 'task-1', { id: 'task-1' });
    store.putRecord('task', 'task-2', { id: 'task-2' });
    store.putRecord('user-message', 'm1', { taskId: 'task-1' });
    store.putRecord('user-message', 'm2', { taskId: 'task-2' });
    const measured = authority.read({});
    expect(measured.counts.archivedTasks).toBe(1);
    // task-1's own task row and its message stay in chat; task-2's move to archive.
    expect(segmentOf(measured, 'chat').items).toBe(2);
    expect(segmentOf(measured, 'archive').items).toBe(2);
  });

  it('keeps application state that owns no conversation out of the chat slice', () => {
    const { store, authority } = environment();
    store.putRecord('connection', 'connection', { label: 'Synthetic' });
    store.putRecord('run-preset', 'preset', { name: 'x' });
    const measured = authority.read({});
    expect(segmentOf(measured, 'chat').items).toBe(0);
    expect(segmentOf(measured, 'other').items).toBe(2);
  });

  it('counts working-copy records in the worktree slice and artifacts on their own line', () => {
    const { store, artifacts, authority } = environment();
    artifacts.put('artifact bytes');
    store.putRecord('workspace-revision', 'a'.repeat(64), {
      taskId: 'task-1',
      workspaceId: 'ws-1',
      revisionHash: 'a'.repeat(64),
    });
    const measured = authority.read({});
    expect(segmentOf(measured, 'worktree').items).toBe(1);
    expect(measured.artifactBytes).toBe('artifact bytes'.length);
    expect(measured.counts.artifacts).toBe(1);
    // Artifacts are reported separately, never folded into a slice.
    expect(measured.totalBytes).toBe(segmentOf(measured, 'worktree').bytes);
  });

  it('reports a disk total that is at least the record total, without pretending they match', () => {
    const { store, authority } = environment();
    store.putRecord('task', 'task-1', { id: 'task-1' });
    const measured = authority.read({});
    // SQLite pages and the WAL are real bytes that belong to no slice.
    expect(measured.diskBytes).toBeGreaterThanOrEqual(measured.totalBytes);
    expect(measured.paths.dataDir).toContain('horae-storage-');
  });
});
