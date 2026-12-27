import assert from 'node:assert/strict';
import { it, expect } from 'vitest';
import {
  PROJECT_LIMITS,
  ProjectManifestSchema,
  projectEntry,
  projectToolBounds,
  type ProjectManifest,
  type ProjectEntry,
} from '../packages/contracts/src/project.js';
import { WORKSPACE_LIMITS, WorkspaceToolCallSchema } from '../packages/contracts/src/workspace.js';
import {
  checkEditBase,
  workspaceManifestBounds,
  workspaceManifestChanges,
} from '../packages/workspaces/src/index.js';

const oldHash = 'a'.repeat(64);
const newHash = 'b'.repeat(64);

function build(entries: ProjectEntry[]) {
  return ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-01-01T00:00:00.000Z',
    consistency: 'per-file-capture',
    excludedCount: 0,
    exclusions: [],
    partial: false,
    entries,
    totalBytes: entries.reduce((n, e) => n + e.size, 0),
  });
}
const entry = (path: string, size = 1, artifactHash = oldHash) => ({ path, artifactHash, size });

function reference(a: ProjectManifest, b: ProjectManifest) {
  const map = (m: ProjectManifest) => new Map(m.entries.map((e) => [e.path, e.artifactHash]));
  const old = map(a),
    current = map(b);
  return [...new Set([...old.keys(), ...current.keys()])].sort().flatMap((path) => {
    const beforeHash = old.get(path) ?? null,
      afterHash = current.get(path) ?? null;
    return beforeHash === afterHash ? [] : [{ path, beforeHash, afterHash }];
  });
}

it('returns exactly the same ordered transitions across 3125 create, delete, modify, unchanged and missing combinations', () => {
  const paths = ['z', 'Z9', '目/录', 'é', 'e\u0301'].sort();
  for (let code = 0; code < 5 ** paths.length; code++) {
    const a: ProjectEntry[] = [],
      b: ProjectEntry[] = [];
    let n = code;
    for (const path of paths) {
      const kind = n % 5;
      n = Math.floor(n / 5);
      if (kind >= 2) a.push(entry(path));
      if (kind === 1 || kind >= 3) b.push(entry(path, 1, kind === 4 ? newHash : oldHash));
    }
    const before = build(a),
      after = build(b);
    assert.deepEqual(workspaceManifestChanges(before, after), reference(before, after));
  }
});

it('matches every path and misses every near neighbor at the file limit without case folding or normalization', () => {
  const paths = ['A.ts', 'a/inner', 'e\u0301', 'é', '汉字', '🧭', '\uE000'];
  while (paths.length < PROJECT_LIMITS.files)
    paths.push('tree/' + paths.length.toString().padStart(4, '0'));
  const data = build(paths.sort().map((p, i) => entry(p, i % 37)));
  const indexed = new Map(data.entries.map((e) => [e.path, e]));
  for (const p of [
    ...paths,
    ...paths.map((p) => p + '!'),
    'a.ts',
    'a/Inner',
    'tree/0000',
    '🧪',
    '\uFFFF',
  ]) {
    const expected = indexed.get(p);
    assert.equal(projectEntry(data, p), expected);
    assert.equal(
      projectToolBounds(data, {
        name: 'project.read',
        arguments: { path: p, offsetBytes: 0, maxBytes: 512 },
      }).maxScannedBytes,
      expected?.size ?? 0,
    );
  }
  expect(projectEntry(build([]), 'missing')).toBeUndefined();
  const empty = build([]);
  expect(workspaceManifestChanges(data, empty)).toEqual(reference(data, empty));
  expect(workspaceManifestChanges(empty, data)).toEqual(reference(empty, data));
  expect(() => build([entry('z'), entry('A')])).toThrow();
  expect(() => build([entry('A.ts'), entry('a.ts')])).toThrow();
});

it('matches the full scan allocation for mixed edits and rejects any stale base before reading file contents', () => {
  const manifest = build(
    Array.from({ length: 400 }, (_, i) => entry('src/' + String(i).padStart(4, '0'), i)),
  );
  const edits = Array.from({ length: WORKSPACE_LIMITS.edits }, (_, i) =>
    i % 3 === 0
      ? { op: 'create', path: 'new/' + i, expectedHash: null, content: 'new' }
      : { op: 'delete', path: manifest.entries[399 - i * 21]!.path, expectedHash: oldHash },
  );
  const call = WorkspaceToolCallSchema.parse({
    name: 'workspace.edit',
    arguments: { expectedRevisionHash: oldHash, edits },
  });
  if (call.name !== 'workspace.edit') throw new Error('Expected edit');
  const touched = new Set(edits.map((e) => e.path));
  expect(workspaceManifestBounds(manifest, call)).toEqual({
    maxScannedBytes: manifest.entries
      .filter((e) => touched.has(e.path))
      .reduce((sum, e) => sum + e.size, 0),
    maxResultBytes: PROJECT_LIMITS.resultBytes,
    maxWrittenBytes: WORKSPACE_LIMITS.writtenBytes,
  });
  expect(checkEditBase(manifest, call.arguments.edits)).toBeUndefined();
  for (const [i, edit] of call.arguments.edits.entries()) {
    const stale = call.arguments.edits.slice();
    stale[i] =
      edit.op === 'create'
        ? { ...edit, path: manifest.entries[i]!.path }
        : { ...edit, expectedHash: newHash };
    expect(checkEditBase(manifest, stale)).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
      message: expect.stringContaining('edit ' + (i + 1) + ' '),
    });
  }
});
