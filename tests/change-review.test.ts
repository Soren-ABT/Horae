import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { loadProjectManifest } from '../packages/projects/src/index.js';
import {
  createWorkspaceRevision,
  loadWorkspaceRevision,
} from '../packages/workspaces/src/index.js';
import {
  ChangeReviewAuthority,
  type ChangeReviewWorkspace,
} from '../packages/kernel/src/change-review-state.js';
import type { WorkspaceRevision } from '../packages/contracts/src/workspace.js';

/**
 * A change set is the revision's own `changes[]` plus the two line counts a
 * person scans for. These tests pin the three things that are easy to get wrong:
 * the page order, the honesty of a count that cannot be proven, and the fact
 * that an undo is a new revision rather than a rewrite.
 */

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(resolve(directory), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? '';
  }
  return '';
}

function environment() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-change-review-'));
  directories.push(directory);
  const artifacts = new ArtifactStore(directory);
  const entry = (path: string, content: string) => {
    const artifact = artifacts.put(content);
    return { path, artifactHash: artifact.hash, size: artifact.size };
  };
  const createdAt = '2026-11-07T00:00:00.000Z';
  const manifest = (entries: ReturnType<typeof entry>[]) =>
    artifacts.put(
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
  const summaryOf = (hash: string, size: number, fileCount = 1) => ({
    id: 'ws-1',
    label: 'workspace',
    manifestHash: hash,
    createdAt,
    fileCount,
    totalBytes: size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1' as const,
  });
  /** Append one revision whose manifest is the given entries, exactly as an edit would. */
  const append = (
    parentHash: string,
    entries: ReturnType<typeof entry>[],
  ): { hash: string; revision: WorkspaceRevision } => {
    const parent = loadWorkspaceRevision(directory, parentHash);
    const before = new Map(
      loadProjectManifest(directory, parent.project).entries.map((item) => [
        item.path,
        item.artifactHash,
      ]),
    );
    const after = new Map(entries.map((item) => [item.path, item.artifactHash]));
    const changes = [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((path) => {
      const from = before.get(path) ?? null,
        to = after.get(path) ?? null;
      return from === to ? [] : [{ path, beforeHash: from, afterHash: to }];
    });
    const produced = manifest(entries);
    const next = {
      ...parent,
      parentRevisionHash: parentHash,
      sequence: parent.sequence + 1,
      project: {
        ...parent.project,
        manifestHash: produced.hash,
        fileCount: entries.length,
        totalBytes: entries.reduce((sum, item) => sum + item.size, 0),
      },
      changes,
    };
    const hash = artifacts.put(canonicalJson(next)).hash;
    return { hash, revision: loadWorkspaceRevision(directory, hash) };
  };
  let head: string | null = null;
  const authority = new ChangeReviewAuthority({
    workspace: (): ChangeReviewWorkspace | null =>
      head === null ? null : { id: 'ws-1', revisionHash: head, state: 'ACTIVE' },
    dataDir: directory,
    read: (hash) => artifacts.read(hash),
  });
  return {
    directory,
    artifacts,
    entry,
    manifest,
    summaryOf,
    append,
    authority,
    track: (hash: string) => {
      head = hash;
    },
  };
}

describe('change sets', () => {
  it('reports no head when the task has no working copy', () => {
    const env = environment();
    const view = env.authority.list({ taskId: 'task-1' });
    expect(view.head).toBeNull();
    expect(view.changeSets).toEqual([]);
    expect(view.total).toBe(0);
  });

  it('lists change sets newest first with an exact per-file count', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\nb\n')]).hash, 4),
    );
    env.track(base.revisionHash);
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', 'a\nc\nd\n')]);
    env.track(two.hash);
    const three = env.append(two.hash, [env.entry('src/main.ts', 'a\nc\nd\ne\n')]);
    env.track(three.hash);

    const view = env.authority.list({ taskId: 'task-1', limit: 10 });
    // The branch root carries no changes, so it is not a change set.
    expect(view.total).toBe(2);
    expect(view.changeSets.map((set) => set.sequence)).toEqual([2, 1]);
    expect(view.head).toBe(three.hash);
    const first = view.changeSets[0]!;
    expect(first.files).toHaveLength(1);
    expect(first.files[0]).toMatchObject({
      path: 'src/main.ts',
      status: 'modified',
      added: 1,
      removed: 0,
      lines: 'exact',
    });
    expect(first.totalAdded).toBe(1);
    expect(first.totalRemoved).toBe(0);
    expect(first.partial).toBe(false);
    expect(first.parentRevisionHash).toBe(two.hash);
  });

  it('marks a file whose diff exceeds the budget instead of guessing a number', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'only\n')]).hash, 5),
    );
    env.track(base.revisionHash);
    const huge = 'line\n'.repeat(5_000);
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', huge)]);
    env.track(two.hash);

    const view = env.authority.list({ taskId: 'task-1', limit: 10 });
    const file = view.changeSets[0]!.files[0]!;
    expect(file.lines).toBe('limit');
    expect(file.added).toBeNull();
    expect(file.removed).toBeNull();
    // The totals are then a lower bound, and the card must be able to say so.
    expect(view.changeSets[0]!.partial).toBe(true);
  });

  it('distinguishes added and deleted files from modified ones', () => {
    const env = environment();
    // Manifest entries must be sorted; the schema refuses an out-of-order list.
    const start = [env.entry('src/gone.ts', 'gone\n'), env.entry('src/keep.ts', 'keep\n')];
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(
        env.manifest(start).hash,
        start.reduce((sum, item) => sum + item.size, 0),
        2,
      ),
    );
    env.track(base.revisionHash);
    const two = env.append(base.revisionHash, [
      env.entry('src/keep.ts', 'keep\n'),
      env.entry('src/new.ts', 'new\n'),
    ]);
    env.track(two.hash);

    const files = env.authority.list({ taskId: 'task-1', limit: 10 }).changeSets[0]!.files;
    expect(files.map((file) => [file.path, file.status])).toEqual([
      ['src/gone.ts', 'deleted'],
      ['src/new.ts', 'added'],
    ]);
    expect(files[0]!.added).toBe(0);
    expect(files[0]!.removed).toBe(1);
    expect(files[1]!.added).toBe(1);
    expect(files[1]!.removed).toBe(0);
  });

  it('pages by sequence without repeating or skipping a change set', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', '0\n')]).hash, 2),
    );
    let current = base.revisionHash;
    env.track(current);
    for (let index = 1; index <= 3; index += 1) {
      const next = env.append(current, [env.entry('src/main.ts', index + '\n')]);
      current = next.hash;
      env.track(current);
    }

    const first = env.authority.list({ taskId: 'task-1', limit: 2 });
    expect(first.changeSets.map((set) => set.sequence)).toEqual([3, 2]);
    expect(first.total).toBe(3);
    expect(first.hasMore).toBe(true);
    expect(first.nextBeforeSequence).toBe(2);

    const second = env.authority.list({
      taskId: 'task-1',
      limit: 2,
      beforeSequence: first.nextBeforeSequence,
    });
    expect(second.changeSets.map((set) => set.sequence)).toEqual([1]);
    expect(second.hasMore).toBe(false);
    expect(second.nextBeforeSequence).toBeNull();
    // The cursor is exclusive, so the two pages cannot overlap.
    expect(
      new Set([...first.changeSets, ...second.changeSets].map((set) => set.revisionHash)).size,
    ).toBe(3);
  });
});

describe('change set undo', () => {
  it('refuses a head the caller no longer sees', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\n')]).hash, 2),
    );
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', 'b\n')]);
    env.track(two.hash);
    expect(
      codeOf(() =>
        env.authority.revert({
          taskId: 'task-1',
          expectedRevision: 1,
          expectedHead: base.revisionHash,
          revisionHash: base.revisionHash,
        }),
      ),
    ).toBe('VERSION_CONFLICT');
  });

  it('refuses a target that is not an ancestor of the head', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\n')]).hash, 2),
    );
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', 'b\n')]);
    env.track(two.hash);
    expect(
      codeOf(() =>
        env.authority.revert({
          taskId: 'task-1',
          expectedRevision: 1,
          expectedHead: two.hash,
          revisionHash: two.hash,
        }),
      ),
    ).toBe('VERSION_CONFLICT');
  });

  it('restores the target content as a new head and returns its own change set', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\n')]).hash, 2),
    );
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', 'b\n')]);
    env.track(two.hash);

    const reverted = env.authority.revert({
      taskId: 'task-1',
      expectedRevision: 1,
      expectedHead: two.hash,
      revisionHash: base.revisionHash,
      reason: 'undo',
    });
    expect(reverted.revertedRevisionHash).toBe(base.revisionHash);
    expect(reverted.changeSet.parentRevisionHash).toBe(two.hash);
    expect(reverted.changeSet.revisionHash).toBe(reverted.revisionHash);
    // The restored content is the base's, and the base itself is untouched.
    const restored = loadWorkspaceRevision(env.directory, reverted.revisionHash);
    expect(restored.sequence).toBe(2);
    expect(restored.project.manifestHash).toBe(base.revision.project.manifestHash);
    expect(loadWorkspaceRevision(env.directory, base.revisionHash).sequence).toBe(0);
  });

  it('refuses an undo of a working copy that is no longer active', () => {
    const env = environment();
    const directory = env.directory;
    const authority = new ChangeReviewAuthority({
      workspace: () => ({ id: 'ws-1', revisionHash: 'a'.repeat(64), state: 'REVOKED' }),
      dataDir: directory,
      read: (hash) => env.artifacts.read(hash),
    });
    expect(
      codeOf(() =>
        authority.revert({
          taskId: 'task-1',
          expectedRevision: 1,
          expectedHead: 'a'.repeat(64),
          revisionHash: 'b'.repeat(64),
        }),
      ),
    ).toBe('WORKSPACE_NOT_ACTIVE');
  });
});

describe('revision containment', () => {
  it('accepts the head and its ancestors, and nothing else', () => {
    const env = environment();
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\n')]).hash, 2),
    );
    const two = env.append(base.revisionHash, [env.entry('src/main.ts', 'b\n')]);
    env.track(two.hash);
    const other = createWorkspaceRevision(
      env.directory,
      'ws-2',
      env.summaryOf(env.manifest([env.entry('src/main.ts', 'a\n')]).hash, 2),
    );
    expect(env.authority.contains('task-1', two.hash)).toBe(true);
    expect(env.authority.contains('task-1', base.revisionHash)).toBe(true);
    // A hash that exists on disk but belongs to another branch must not resolve.
    expect(env.authority.contains('task-1', other.revisionHash)).toBe(false);
    expect(env.authority.contains('task-1', 'f'.repeat(64))).toBe(false);
  });
});
