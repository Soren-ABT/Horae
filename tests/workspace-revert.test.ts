import { createHash } from 'node:crypto';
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
  revertWorkspaceRevision,
} from '../packages/workspaces/src/index.js';
import type { WorkspaceRevision } from '../packages/contracts/src/workspace.js';

/**
 * Undo must be a new revision, never a rewrite: the whole point is that the
 * earlier history stays readable and the undo can itself be undone.
 */

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(resolve(directory), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function environment() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-revert-'));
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
  /** Append one revision whose manifest is the given entries, as an edit would. */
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
  return { directory, artifacts, entry, manifest, summaryOf, append };
}

describe('workspace revert', () => {
  it('restores an earlier manifest as a new head instead of rewriting history', () => {
    const env = environment();
    const first = env.entry('main.ts', 'export const value = 1;\n');
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    // Two edits: base -> v2 -> v3
    const second = env.entry('main.ts', 'export const value = 2;\n');
    const v2 = env.append(base.revisionHash, [second]);
    const third = env.entry('main.ts', 'export const value = 3;\n');
    const v3 = env.append(v2.hash, [third]);

    const reverted = revertWorkspaceRevision(env.directory, v3.hash, base.revisionHash);
    expect(reverted.revision.sequence).toBe(3);
    expect(reverted.revision.parentRevisionHash).toBe(v3.hash);
    // The restored content is the base's, and the base is still readable.
    expect(reverted.revision.project.manifestHash).toBe(base.revision.project.manifestHash);
    expect(loadWorkspaceRevision(env.directory, base.revisionHash).sequence).toBe(0);
    // Reverting is itself a change, so it shows up as one.
    expect(reverted.revision.changes).toHaveLength(1);
    expect(reverted.revision.changes[0]!.path).toBe('main.ts');
  });

  it('is deterministic, so a retried revert produces the same revision', () => {
    const env = environment();
    const first = env.entry('main.ts', 'a\n');
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const second = env.entry('main.ts', 'b\n');
    const v2 = env.append(base.revisionHash, [second]);
    const one = revertWorkspaceRevision(env.directory, v2.hash, base.revisionHash);
    const two = revertWorkspaceRevision(env.directory, v2.hash, base.revisionHash);
    expect(two.revisionHash).toBe(one.revisionHash);
  });

  it('restores changes spanning several edit calls and refuses a sibling revision', () => {
    const env = environment();
    const original = Array.from({ length: 20 }, (_, i) =>
      env.entry(`file-${String(i).padStart(2, '0')}.ts`, 'a\n'),
    );
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest(original).hash, 40, original.length),
    );
    const editHalf = (offset: number) =>
      original.map((item, index) =>
        index >= offset && index < offset + 10 ? env.entry(item.path, 'b\n') : item,
      );
    const first = env.append(base.revisionHash, editHalf(0));
    const sibling = env.append(base.revisionHash, editHalf(10));
    const head = env.append(
      first.hash,
      original.map((item) => env.entry(item.path, 'b\n')),
    );
    expect(() => revertWorkspaceRevision(env.directory, head.hash, sibling.hash)).toThrow(
      'WORKSPACE_REVERT_NOT_ANCESTOR',
    );
    const reverted = revertWorkspaceRevision(env.directory, head.hash, base.revisionHash);
    expect(reverted.revision.changes).toHaveLength(20);
    expect(loadWorkspaceRevision(env.directory, reverted.revisionHash).project).toEqual(
      base.revision.project,
    );
  });

  it('refuses to revert to the head itself or to a later revision', () => {
    const env = environment();
    const first = env.entry('main.ts', 'a\n');
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const second = env.entry('main.ts', 'b\n');
    const v2 = env.append(base.revisionHash, [second]);
    expect(() => revertWorkspaceRevision(env.directory, v2.hash, v2.hash)).toThrow(
      'WORKSPACE_REVERT_NOT_ANCESTOR',
    );
    expect(() => revertWorkspaceRevision(env.directory, base.revisionHash, v2.hash)).toThrow(
      'WORKSPACE_REVERT_NOT_ANCESTOR',
    );
  });

  it('refuses a revert that would not change anything', () => {
    const env = environment();
    const first = env.entry('main.ts', 'a\n');
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const second = env.entry('main.ts', 'b\n');
    const v2 = env.append(base.revisionHash, [second]);
    // A child whose content equals the base, then a revert back to the base.
    const same = env.entry('main.ts', 'a\n');
    const v3 = env.append(v2.hash, [same]);
    expect(() => revertWorkspaceRevision(env.directory, v3.hash, base.revisionHash)).toThrow(
      'WORKSPACE_REVERT_NO_CHANGE',
    );
  });

  it('rejects a target from another workspace', () => {
    const env = environment();
    const first = env.entry('main.ts', 'a\n');
    const other = createWorkspaceRevision(
      env.directory,
      'ws-2',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const second = env.entry('main.ts', 'b\n');
    const v2 = env.append(base.revisionHash, [second]);
    expect(() => revertWorkspaceRevision(env.directory, v2.hash, other.revisionHash)).toThrow(
      'WORKSPACE_REVERT_MISMATCH',
    );
  });

  it('keeps the content hash of the restored manifest, not a recomputed guess', () => {
    const env = environment();
    const first = env.entry('main.ts', 'a\n');
    const base = createWorkspaceRevision(
      env.directory,
      'ws-1',
      env.summaryOf(env.manifest([first]).hash, first.size),
    );
    const second = env.entry('main.ts', 'b\n');
    const v2 = env.append(base.revisionHash, [second]);
    const reverted = revertWorkspaceRevision(env.directory, v2.hash, base.revisionHash);
    const restored = loadWorkspaceRevision(env.directory, reverted.revisionHash);
    // The manifest artifact the restored revision points at is the original one.
    expect(restored.project.manifestHash).toBe(base.revision.project.manifestHash);
    expect(createHash('sha256').update(canonicalJson(restored)).digest('hex')).toBe(
      reverted.revisionHash,
    );
  });
});
