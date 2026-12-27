import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
  PROJECT_LIMITS,
} from '../packages/contracts/src/project.js';
import {
  WorkspaceToolCallSchema,
  WorkspaceToolResultSchema,
  type WorkspaceEdit,
} from '../packages/contracts/src/workspace.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { loadProjectManifest } from '../packages/projects/src/index.js';
import {
  addWorkspaceRoot,
  createWorkspaceRevision,
  loadWorkspaceRevision,
  executeWorkspaceTool,
  materializeWorkspaceRevision,
  revertWorkspaceRevision,
  syncWorkspaceFromDisk,
  workspaceToolBounds,
  getWorkspaceChanges,
  readWorkspaceFile,
} from '../packages/workspaces/src/index.js';
import { executeProjectTool } from '../packages/projects/src/index.js';

const roots: string[] = [];
const hash = '0'.repeat(64);
function setup(
  files: Record<string, string | Uint8Array> = {
    'src/main.ts': 'const answer = 1;\n',
    'README.md': '# Original\n',
  },
) {
  const data = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
  roots.push(data);
  const artifacts = new ArtifactStore(data);
  const entries = Object.entries(files)
    .map(([path, content]) => ({
      path,
      artifactHash: artifacts.put(content).hash,
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-10-31T00:00:00.000Z',
    consistency: 'per-file-capture',
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    excludedCount: 2,
    partial: true,
    exclusions: [{ reason: 'DEFAULT_EXCLUSION', count: 2 }],
  });
  const base = ProjectSnapshotSummarySchema.parse({
    id: 'snapshot-1',
    label: 'Fixture',
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt: manifest.createdAt,
    fileCount: entries.length,
    totalBytes: manifest.totalBytes,
    excludedCount: 2,
    partial: true,
    policyVersion: 'project-readonly-v1',
  });
  const created = createWorkspaceRevision(data, 'workspace-1', base);
  function edit(edits: WorkspaceEdit[], revisionHash = created.revisionHash) {
    return executeWorkspaceTool(data, revisionHash, {
      name: 'workspace.edit',
      arguments: { expectedRevisionHash: revisionHash, edits },
    });
  }
  function fileHash(path: string) {
    return entries.find((entry) => entry.path === path)!.artifactHash;
  }
  return { data, artifacts, base, manifest, ...created, edit, fileHash };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-workspace-test-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('immutable workspace revisions', () => {
  it('reads one manifest per validated revision inside a single operation and rechecks the next operation', () => {
    const f = setup();
    const path = 'src/main.ts';
    const first = f.edit([
      { op: 'append', path, expectedHash: f.fileHash(path), content: '// next' },
    ]).payload;
    if (first.kind !== 'edit') throw Error('EXPECTED_EDIT');
    const child = first.nextRevisionHash;
    const { project } = loadWorkspaceRevision(f.data, child);
    const call = WorkspaceToolCallSchema.parse({
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: child,
        edits: [
          { op: 'append', path, expectedHash: first.changes[0]!.afterHash, content: '\n// last' },
        ],
      },
    });
    const read = ArtifactStore.prototype.read;
    const reader = vi.spyOn(ArtifactStore.prototype, 'read');
    const count = (hash: string) => reader.mock.calls.filter(([id]) => id === hash).length;
    for (const action of [
      () => workspaceToolBounds(f.data, child, call),
      () => executeWorkspaceTool(f.data, child, call),
    ]) {
      reader.mockClear();
      action();
      expect(count(child)).toBe(1);
      expect(count(f.revisionHash)).toBe(1);
      expect(count(f.base.manifestHash)).toBe(1);
      expect(count(project.manifestHash)).toBe(1);
    }
    reader.mockImplementation(function (this: ArtifactStore, key, limit) {
      if (key === f.base.manifestHash) throw new Error('DAMAGED_PARENT');
      return read.call(this, key, limit);
    });
    expect(() => workspaceToolBounds(f.data, child, call)).toThrow('DAMAGED_PARENT');
    expect(() => executeWorkspaceTool(f.data, child, call)).toThrow('DAMAGED_PARENT');
  });

  it('chains chunks from immutable receipts, preserving old bytes and rejecting stale retries', () => {
    const f = setup(),
      path = 'draft.tex',
      initial = '\uFEFF标题\r\n第一段';
    const first = f.edit([{ op: 'create', path, expectedHash: null, content: initial }]).payload;
    if (first.kind !== 'edit') throw Error('EXPECTED_EDIT');
    const expectedHash = first.changes[0]!.afterHash!;
    const chunk = { op: 'append' as const, path, expectedHash, content: '末尾\n第二段' };
    const second = f.edit([chunk], first.nextRevisionHash);
    const result = second.payload;
    if (result.kind !== 'edit') throw Error('EXPECTED_EDIT');
    const combined = initial + '末尾\r\n第二段';
    const afterHash = createHash('sha256').update(combined).digest('hex');
    expect(second.sourceRefs).toEqual([{ path, artifactHash: expectedHash }]);
    expect(second.scannedBytes).toBe(Buffer.byteLength(initial));
    expect(result.writtenBytes).toBe(Buffer.byteLength(combined));
    expect(result.changes).toEqual([{ path, beforeHash: expectedHash, afterHash }]);
    expect(f.artifacts.read(expectedHash).toString('utf8')).toBe(initial);
    expect(f.artifacts.read(afterHash).toString('utf8')).toBe(combined);
    expect(f.edit([chunk], first.nextRevisionHash)).toEqual(second);
    expect(f.edit([chunk], result.nextRevisionHash).payload).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
    });
    expect(
      executeWorkspaceTool(f.data, result.nextRevisionHash, {
        name: 'workspace.edit',
        arguments: { edits: [chunk], expectedRevisionHash: first.nextRevisionHash },
      }).payload,
    ).toMatchObject({ code: 'WORKSPACE_REVISION_CONFLICT' });
    const third = f.edit(
      [{ ...chunk, expectedHash: afterHash, content: '\n\\end{document}\n' }],
      result.nextRevisionHash,
    ).payload;
    if (third.kind !== 'edit') throw Error('EXPECTED_EDIT');
    expect(f.artifacts.read(third.changes[0]!.afterHash!).toString('utf8')).toBe(
      combined + '\r\n\\end{document}\r\n',
    );
  });

  it.each([
    ['', 'abc', 'abc'],
    ['\uFEFFx\r\ny\n', 'z\r\n', '\uFEFFx\r\ny\nz\n'],
    ['x\r\ny\r', '\nz\n', 'x\r\ny\r\nz\r\n'],
    ['x\r\n', '\uFEFFnext\n', 'x\r\nnext\r\n'],
  ])(
    'appends without inserting a separator or restyling the prefix %j',
    (before, content, after) => {
      const f = setup({ a: before });
      const result = f.edit([{ op: 'append', path: 'a', expectedHash: f.fileHash('a'), content }]);
      if (result.payload.kind !== 'edit') throw Error('EXPECTED_EDIT');
      expect(f.artifacts.read(result.payload.changes[0]!.afterHash!)).toEqual(Buffer.from(after));
    },
  );

  it('refuses missing, invalid or duplicate append targets and meters full output bytes', () => {
    const f = setup({ a: 'a'.repeat(PROJECT_LIMITS.fileBytes - 1), b: 'b' });
    const chunk = { op: 'append' as const, path: 'a', expectedHash: f.fileHash('a'), content: 'x' };
    const before = fs.readdirSync(f.artifacts.directory);
    for (const edits of [
      [{ ...chunk, expectedHash: null }],
      [{ ...chunk, content: '' }],
      [{ ...chunk, content: '\0' }],
      [{ ...chunk, content: '\ud800' }],
      [{ ...chunk, path: '../a' }],
      [chunk, { ...chunk, path: 'A' }],
    ]) {
      expect(
        executeWorkspaceTool(f.data, f.revisionHash, {
          name: 'workspace.edit',
          arguments: { expectedRevisionHash: f.revisionHash, edits },
        }).status,
      ).toBe('INVALID_REQUEST');
    }
    expect(f.edit([{ ...chunk, path: 'absent' }]).payload).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
    });
    expect(f.edit([{ ...chunk, content: '😀'.repeat(20000) }]).payload).toMatchObject({
      code: 'WORKSPACE_CALL_LIMIT',
    });
    expect(f.edit([{ ...chunk, content: '好' }]).payload).toMatchObject({
      code: 'WORKSPACE_WRITE_LIMIT',
    });
    expect(
      f.edit([chunk, { ...chunk, path: 'b', expectedHash: f.fileHash('b') }]).payload,
    ).toMatchObject({
      code: 'WORKSPACE_WRITE_LIMIT',
    });
    expect(fs.readdirSync(f.artifacts.directory)).toEqual(before);
  });

  it('publishes appended content to a direct project only after disk revalidation', () => {
    const f = setup({ a: 'original' });
    const sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot);
    const target = join(sourceRoot, 'a');
    fs.writeFileSync(target, 'original');
    const direct = createWorkspaceRevision(f.data, 'workspace-append', f.base, sourceRoot);
    const chunk = { op: 'append' as const, path: 'a', expectedHash: f.fileHash('a'), content: '+' };
    const result = f.edit([chunk], direct.revisionHash).payload;
    if (result.kind !== 'edit') throw Error('EXPECTED_EDIT');
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    fs.writeFileSync(target, 'external');
    expect(f.edit([chunk], direct.revisionHash).payload).toMatchObject({
      code: 'WORKSPACE_DISK_CONFLICT',
    });
    expect(() =>
      materializeWorkspaceRevision(f.data, direct.revisionHash, result.nextRevisionHash),
    ).toThrow('WORKSPACE_DISK_CONFLICT');
    expect(fs.readFileSync(target, 'utf8')).toBe('external');
    fs.writeFileSync(target, 'original');
    materializeWorkspaceRevision(f.data, direct.revisionHash, result.nextRevisionHash);
    expect(fs.readFileSync(target, 'utf8')).toBe('original+');
  });

  it('preserves a BOM and CRLF line endings when a direct edit is written', () => {
    const original = Buffer.from('\uFEFFconst answer = 1;\r\n// crlf-marker\r\n');
    const f = setup({
      'src/main.ts': original,
      'README.md': '# Original\r\n',
    });
    const sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot);
    fs.mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), original);
    fs.writeFileSync(join(sourceRoot, 'README.md'), '# Original\r\n');
    const direct = createWorkspaceRevision(f.data, 'workspace-style', f.base, sourceRoot);
    const result = f.edit(
      [
        {
          op: 'replace',
          path: 'src/main.ts',
          expectedHash: f.fileHash('src/main.ts'),
          oldText: 'const answer = 1;',
          newText: 'const answer = 2;',
        },
      ],
      direct.revisionHash,
    );
    if (result.payload.kind !== 'edit') throw new Error('EXPECTED_EDIT');
    materializeWorkspaceRevision(f.data, direct.revisionHash, result.payload.nextRevisionHash);
    const written = fs.readFileSync(join(sourceRoot, 'src', 'main.ts'));
    expect(written).toEqual(Buffer.from('\uFEFFconst answer = 2;\r\n// crlf-marker\r\n'));
    const revision = loadWorkspaceRevision(f.data, result.payload.nextRevisionHash);
    expect(
      loadProjectManifest(f.data, revision.project).entries.find(
        (entry) => entry.path === 'src/main.ts',
      )!.artifactHash,
    ).toBe(createHash('sha256').update(written).digest('hex'));
  });

  it('adds an external directory and edits it through the same revision', () => {
    const f = setup(),
      sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-')),
      extraRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot, extraRoot);
    fs.mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'const answer = 1;\n');
    fs.writeFileSync(join(sourceRoot, 'README.md'), '# Original\n');
    fs.writeFileSync(join(extraRoot, 'notes.txt'), 'external note\n');
    const direct = createWorkspaceRevision(f.data, 'workspace-roots', f.base, sourceRoot);
    const added = addWorkspaceRoot(f.data, direct.revisionHash, extraRoot);
    expect(added.revision.roots).toEqual([
      { alias: 'root-1', path: fs.realpathSync.native(extraRoot) },
    ]);
    const manifest = loadProjectManifest(f.data, added.revision.project);
    expect(manifest.entries.some((entry) => entry.path === 'root-1/notes.txt')).toBe(true);
    const edited = f.edit(
      [
        {
          op: 'create',
          path: 'root-1/created.txt',
          expectedHash: null,
          content: 'from the additional root\n',
        },
      ],
      added.revisionHash,
    );
    if (edited.payload.kind !== 'edit') throw new Error('EXPECTED_EDIT');
    materializeWorkspaceRevision(f.data, added.revisionHash, edited.payload.nextRevisionHash);
    expect(fs.readFileSync(join(extraRoot, 'created.txt'), 'utf8')).toBe(
      'from the additional root\n',
    );
    fs.writeFileSync(join(extraRoot, 'notes.txt'), 'changed externally\n');
    const synced = syncWorkspaceFromDisk(f.data, edited.payload.nextRevisionHash);
    expect(synced?.revision.changes.map((change) => change.path)).toContain('root-1/notes.txt');
  });

  it('restores the project directory when a direct revision is reverted', () => {
    const f = setup(),
      sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot);
    fs.mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'const answer = 1;\n');
    fs.writeFileSync(join(sourceRoot, 'README.md'), '# Original\n');
    const direct = createWorkspaceRevision(f.data, 'workspace-undo', f.base, sourceRoot);
    const edited = f.edit(
      [
        {
          op: 'replace',
          path: 'src/main.ts',
          expectedHash: f.fileHash('src/main.ts'),
          oldText: 'const answer = 1;',
          newText: 'const answer = 2;',
        },
      ],
      direct.revisionHash,
    );
    if (edited.payload.kind !== 'edit') throw new Error('EXPECTED_EDIT');
    materializeWorkspaceRevision(f.data, direct.revisionHash, edited.payload.nextRevisionHash);
    expect(fs.readFileSync(join(sourceRoot, 'src', 'main.ts'), 'utf8')).toBe('const answer = 2;\n');
    const reverted = revertWorkspaceRevision(
      f.data,
      edited.payload.nextRevisionHash,
      direct.revisionHash,
    );
    materializeWorkspaceRevision(f.data, edited.payload.nextRevisionHash, reverted.revisionHash);
    expect(fs.readFileSync(join(sourceRoot, 'src', 'main.ts'), 'utf8')).toBe('const answer = 1;\n');
  });

  it('folds external disk edits into a revision before a turn', () => {
    const f = setup(),
      sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot);
    fs.mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'const answer = 1;\n');
    fs.writeFileSync(join(sourceRoot, 'README.md'), '# Original\n');
    const direct = createWorkspaceRevision(f.data, 'workspace-sync', f.base, sourceRoot);
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'const answer = 9;\n');
    fs.writeFileSync(join(sourceRoot, 'src', 'extra.ts'), 'export const extra = true;\n');
    const synced = syncWorkspaceFromDisk(f.data, direct.revisionHash);
    if (!synced) throw new Error('EXPECTED_SYNC');
    expect(synced.revision.changes.map((change) => change.path).sort()).toEqual([
      'src/extra.ts',
      'src/main.ts',
    ]);
    const manifest = loadProjectManifest(f.data, synced.revision.project);
    expect(manifest.entries.find((entry) => entry.path === 'src/main.ts')!.artifactHash).toBe(
      createHash('sha256').update('const answer = 9;\n').digest('hex'),
    );
    expect(syncWorkspaceFromDisk(f.data, synced.revisionHash)).toBeNull();
  });

  it('mirrors a settled revision onto the real project directory and refuses drift', () => {
    const f = setup(),
      sourceRoot = fs.mkdtempSync(join(tmpdir(), 'horae-workspace-test-'));
    roots.push(sourceRoot);
    fs.mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'const answer = 1;\n');
    const direct = createWorkspaceRevision(f.data, 'workspace-direct', f.base, sourceRoot);
    const result = executeWorkspaceTool(f.data, direct.revisionHash, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: direct.revisionHash,
        edits: [
          {
            op: 'replace',
            path: 'src/main.ts',
            expectedHash: f.fileHash('src/main.ts'),
            oldText: '1',
            newText: '42',
          },
        ],
      },
    });
    if (result.payload.kind !== 'edit') throw new Error('EXPECTED_EDIT');
    // The tool only validates; the actor materializes before moving the head.
    expect(fs.readFileSync(join(sourceRoot, 'src', 'main.ts'), 'utf8')).toBe('const answer = 1;\n');
    materializeWorkspaceRevision(f.data, direct.revisionHash, result.payload.nextRevisionHash);
    expect(fs.readFileSync(join(sourceRoot, 'src', 'main.ts'), 'utf8')).toBe(
      'const answer = 42;\n',
    );
    // A person editing the file after the model read it stops the next edit.
    fs.writeFileSync(join(sourceRoot, 'src', 'main.ts'), 'external\n');
    const expectedHash = createHash('sha256').update('const answer = 42;\n').digest('hex');
    const conflict = executeWorkspaceTool(f.data, result.payload.nextRevisionHash, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: result.payload.nextRevisionHash,
        edits: [
          {
            op: 'replace',
            path: 'src/main.ts',
            expectedHash,
            oldText: '42',
            newText: '43',
          },
        ],
      },
    });
    expect(conflict.status).toBe('CONFLICT');
    expect(conflict.payload).toMatchObject({ code: 'WORKSPACE_DISK_CONFLICT' });
  });

  it('creates deterministic isolated roots without changing the imported snapshot', () => {
    const { data, artifacts, base, revisionHash, revision } = setup();
    expect(createWorkspaceRevision(data, 'workspace-1', base)).toEqual({ revisionHash, revision });
    expect(revision.project.id).toBe('workspace-1');
    expect(revision.project.manifestHash).toBe(base.manifestHash);
    expect(loadWorkspaceRevision(data, revisionHash)).toEqual(revision);
    expect(JSON.parse(artifacts.read(base.manifestHash).toString()).entries).toHaveLength(2);
  });
  it('replays the same batch to the exact same content identity, preserving original artifacts', () => {
    const f = setup();
    const edits: WorkspaceEdit[] = [
      {
        op: 'replace',
        path: 'src/main.ts',
        expectedHash: f.fileHash('src/main.ts'),
        oldText: '1',
        newText: '42',
      },
      { op: 'delete', path: 'README.md', expectedHash: f.fileHash('README.md') },
      {
        op: 'create',
        path: 'src/new.ts',
        expectedHash: null,
        content: 'export const ready = true;\n',
      },
    ];
    const result = f.edit(edits);
    expect(result.status).toBe('OK');
    expect(f.edit(edits)).toEqual(result);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    const next = loadWorkspaceRevision(f.data, result.payload.nextRevisionHash);
    expect(next.sequence).toBe(1);
    expect(next.parentRevisionHash).toBe(f.revisionHash);
    expect(next.project.partial).toBe(true);
    expect(next.project.excludedCount).toBe(2);
    expect(f.artifacts.read(f.fileHash('src/main.ts')).toString()).toBe('const answer = 1;\n');
    const read = executeWorkspaceTool(f.data, result.payload.nextRevisionHash, {
      name: 'workspace.read',
      arguments: { path: 'src/main.ts' },
    });
    expect(read.payload).toMatchObject({ kind: 'read', text: 'const answer = 42;\n' });
    expect(read.manifestHash).toBe(next.project.manifestHash);
    expect(read.revisionHash).toBe(result.payload.nextRevisionHash);
    expect(result.scannedBytes).toBe(f.manifest.totalBytes);
    expect(result.sourceRefs).toHaveLength(2);
  });
  it('refuses stale revision and file content expectations without publishing partial results', () => {
    const f = setup(),
      before = fs.readdirSync(f.artifacts.directory);
    const call = {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: hash,
        edits: [{ op: 'create', path: 'new', expectedHash: null, content: 'new' }],
      },
    };
    expect(executeWorkspaceTool(f.data, f.revisionHash, call).status).toBe('CONFLICT');
    const result = f.edit([
      { op: 'create', path: 'new', expectedHash: null, content: 'new' },
      { op: 'write', path: 'src/main.ts', expectedHash: hash, content: 'bad' },
    ]);
    expect(result.status).toBe('CONFLICT');
    expect(fs.readdirSync(f.artifacts.directory)).toEqual(before);
  });
  it.each(['aa', 'no-such-text'])('rejects ambiguous or missing exact replace %s', (oldText) => {
    const f = setup({ a: 'aaa' });
    expect(
      f.edit([{ op: 'replace', path: 'a', expectedHash: f.fileHash('a'), oldText, newText: 'x' }])
        .status,
    ).toBe('CONFLICT');
  });
  it('preserves UTF-8 BOM and CRLF in exact edits and never normalizes unedited text', () => {
    const f = setup({ a: '\ufeff你好\r\nvalue=1\r\n' });
    const result = f.edit([
      {
        op: 'replace',
        path: 'a',
        expectedHash: f.fileHash('a'),
        oldText: 'value=1',
        newText: 'value=😀',
      },
    ]);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    expect(f.artifacts.read(result.payload.changes[0]!.afterHash!).toString()).toBe(
      '\ufeff你好\r\nvalue=😀\r\n',
    );
  });
  it('rejects no-op edits rather than issuing a new revision', () => {
    const f = setup({ a: 'same' });
    expect(
      f.edit([{ op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'same' }]).payload,
    ).toMatchObject({ code: 'WORKSPACE_NO_CHANGE' });
  });
  it('permits an empty created file and later deletion as separate revisions', () => {
    const f = setup({});
    const result = f.edit([{ op: 'create', path: 'empty', expectedHash: null, content: '' }]);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    const result2 = f.edit(
      [{ op: 'delete', path: 'empty', expectedHash: result.payload.changes[0]!.afterHash! }],
      result.payload.nextRevisionHash,
    );
    if (result2.payload.kind !== 'edit') throw new Error('Expected edit');
    expect(getWorkspaceChanges(f.data, f.base, result2.payload.nextRevisionHash).totalChanges).toBe(
      0,
    );
  });
  it.each(['../escape', 'C:/absolute', 'a\\b', 'a:stream', 'NUL.txt', 'file.'])(
    'rejects invalid path %s',
    (path) => {
      const f = setup();
      expect(f.edit([{ op: 'create', path, expectedHash: null, content: 'x' }]).status).toBe(
        'INVALID_REQUEST',
      );
    },
  );
  it.each(['.env', '.git/hooks/x', 'secret.key', '.horae/state', 'node_modules/x'])(
    'refuses excluded scope %s',
    (path) => {
      const f = setup();
      expect(
        f.edit([{ op: 'create', path, expectedHash: null, content: 'x' }]).payload,
      ).toMatchObject({ code: 'WORKSPACE_EXCLUDED_PATH' });
    },
  );
  it.each(['src', 'src/main.ts/child', 'SRC/other.ts', 'SRC/MAIN.ts'])(
    'refuses prefix or case alias %s',
    (path) => {
      const f = setup();
      expect(
        f.edit([{ op: 'create', path, expectedHash: null, content: 'x' }]).payload,
      ).toMatchObject({ code: 'WORKSPACE_PATH_COLLISION' });
    },
  );
  it('rejects duplicate paths, NUL, isolated surrogates and overlarge batch contracts', () => {
    const f = setup();
    for (const content of ['\0', '\ud800'])
      expect(f.edit([{ op: 'create', path: 'new', expectedHash: null, content }]).status).toBe(
        'INVALID_REQUEST',
      );
    const duplicate = [
      { op: 'create', path: 'a', expectedHash: null, content: 'x' },
      { op: 'create', path: 'A', expectedHash: null, content: 'y' },
    ];
    expect(
      WorkspaceToolCallSchema.safeParse({
        name: 'workspace.edit',
        arguments: { expectedRevisionHash: f.revisionHash, edits: duplicate },
      }).success,
    ).toBe(false);
    expect(
      f.edit(
        Array.from({ length: 17 }, (_, i) => ({
          op: 'create',
          path: `new${i}`,
          expectedHash: null,
          content: '',
        })),
      ).status,
    ).toBe('INVALID_REQUEST');
  });
  it('caps aggregate UTF-8 call size, per-file expansion and total newly written bytes', () => {
    const f = setup({ a: 'x'.repeat(600000) + 'A', b: 'x'.repeat(600000) + 'B' });
    expect(
      f.edit([{ op: 'create', path: 'new', expectedHash: null, content: '😀'.repeat(20000) }])
        .status,
    ).toBe('LIMIT_EXCEEDED');
    const result = f.edit([
      { op: 'replace', path: 'a', expectedHash: f.fileHash('a'), oldText: 'A', newText: '1' },
      { op: 'replace', path: 'b', expectedHash: f.fileHash('b'), oldText: 'B', newText: '2' },
    ]);
    expect(result.payload).toMatchObject({ code: 'WORKSPACE_WRITE_LIMIT' });
    expect(result.scannedBytes).toBe(1200002);
  });
  it('rejects unreadable/corrupt touched artifacts as a harness fault rather than success', () => {
    const f = setup({ a: 'abc' });
    fs.writeFileSync(f.artifacts.pathFor(f.fileHash('a')), 'xyz');
    expect(() =>
      f.edit([{ op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'x' }]),
    ).toThrow('ARTIFACT_CORRUPT');
  });
  it('rejects invalid UTF-8 even with a valid content hash', () => {
    const f = setup({ a: new Uint8Array([0xff]) });
    expect(() =>
      f.edit([{ op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'x' }]),
    ).toThrow();
  });
  it('rejects forged changed-file metadata and inconsistent parents', () => {
    const f = setup({ a: 'a' });
    const result = f.edit([
      { op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'b' },
    ]);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    const next = loadWorkspaceRevision(f.data, result.payload.nextRevisionHash);
    const badChange = f.artifacts.put(
      canonicalJson({
        ...next,
        changes: [{ path: 'a', beforeHash: hash, afterHash: next.changes[0]!.afterHash }],
      }),
    ).hash;
    expect(() => loadWorkspaceRevision(f.data, badChange)).toThrow('WORKSPACE_TRANSITION_MISMATCH');
    const badParent = f.artifacts.put(canonicalJson({ ...next, baseSnapshotId: 'other' })).hash;
    expect(() => loadWorkspaceRevision(f.data, badParent)).toThrow('WORKSPACE_PARENT_MISMATCH');
  });
  it('provides paginated base-to-head changes across multiple revisions, not just latest batch', () => {
    const f = setup({ a: 'a', b: 'b', c: 'c' });
    const first = f.edit([
      { op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'aa' },
    ]);
    if (first.payload.kind !== 'edit') throw new Error('Expected edit');
    const second = f.edit(
      [{ op: 'delete', path: 'b', expectedHash: f.fileHash('b') }],
      first.payload.nextRevisionHash,
    );
    if (second.payload.kind !== 'edit') throw new Error('Expected edit');
    const page1 = getWorkspaceChanges(
      f.data,
      f.base,
      second.payload.nextRevisionHash,
      undefined,
      1,
    );
    expect(page1.totalChanges).toBe(2);
    expect(page1.changes[0]!.path).toBe('a');
    expect(page1.hasMore).toBe(true);
    const page2 = getWorkspaceChanges(
      f.data,
      f.base,
      second.payload.nextRevisionHash,
      page1.nextAfterPath!,
      1,
    );
    expect(page2.changes).toEqual([{ path: 'b', beforeHash: f.fileHash('b'), afterHash: null }]);
    expect(page2.hasMore).toBe(false);
    const revision = second.payload.nextRevisionHash;
    expect(() => getWorkspaceChanges(f.data, { ...f.base, id: 'other' }, revision)).toThrow(
      'WORKSPACE_BASE_MISMATCH',
    );
    expect(() => getWorkspaceChanges(f.data, f.base, revision, 'absent')).toThrow(
      'INVALID_DIFF_CURSOR',
    );
  });
  it('exposes correct scan/write reservations and bounds escaped read results with workspace metadata', () => {
    const f = setup({ a: '\u0001'.repeat(16000) });
    const call = WorkspaceToolCallSchema.parse({
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: f.revisionHash,
        edits: [{ op: 'write', path: 'a', expectedHash: f.fileHash('a'), content: 'new' }],
      },
    });
    expect(workspaceToolBounds(f.data, f.revisionHash, call)).toEqual({
      maxScannedBytes: 16000,
      maxResultBytes: 32768,
      maxWrittenBytes: 1048576,
    });
    const result = executeWorkspaceTool(f.data, f.revisionHash, {
      name: 'workspace.read',
      arguments: { path: 'a' },
    });
    expect(WorkspaceToolResultSchema.safeParse(result).success).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.nextOffsetBytes).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768);
    const list = executeWorkspaceTool(f.data, f.revisionHash, {
      name: 'workspace.list',
      arguments: {},
    });
    expect(list.payload).toMatchObject({ kind: 'list', entries: [{ path: 'a' }] });
    const search = executeWorkspaceTool(f.data, f.revisionHash, {
      name: 'workspace.search',
      arguments: { query: 'missing' },
    });
    expect(search.payload).toEqual({ kind: 'search', matches: [] });
  });
  it('trims near-limit escaped read output after a single metered artifact read', () => {
    const path = `${'p'.repeat(240)}/${'q'.repeat(240)}/${'r'.repeat(240)}/file`;
    const f = setup({ [path]: '\u0001'.repeat(6000) });
    const initial = createWorkspaceRevision(f.data, 'w'.repeat(128), f.base);
    const small = executeProjectTool(f.data, initial.revision.project, {
      name: 'project.read',
      arguments: { path, maxBytes: 1 },
    });
    const overhead = Buffer.byteLength(JSON.stringify(small)) - 6;
    const maxBytes = Math.floor((32768 - 128 - overhead - 16) / 6);
    const original = executeProjectTool(f.data, initial.revision.project, {
      name: 'project.read',
      arguments: { path, maxBytes },
    });
    expect(
      Buffer.byteLength(
        JSON.stringify({
          ...original,
          workspaceId: initial.revision.workspaceId,
          revisionHash: initial.revisionHash,
        }),
      ),
    ).toBeGreaterThan(32768);
    const spy = vi.spyOn(ArtifactStore.prototype, 'read');
    const result = executeWorkspaceTool(f.data, initial.revisionHash, {
      name: 'workspace.read',
      arguments: { path, maxBytes },
    });
    expect(spy.mock.calls.filter(([value]) => value === f.fileHash(path))).toHaveLength(1);
    expect(result.scannedBytes).toBe(6000);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768);
    expect(result.nextOffsetBytes).toBeLessThan(maxBytes);
    if (result.payload.kind !== 'read') throw new Error('Expected read');
    expect(result.nextOffsetBytes).toBe(result.payload.bytesRead);
    expect(result.sourceRefs[0]!.lengthBytes).toBe(result.payload.bytesRead);
  });
  it('meters one whole verification and the exact continuation windows across a 1 MiB project and workspace read', () => {
    const path = 'large.txt';
    const body = 'x'.repeat(PROJECT_LIMITS.fileBytes);
    const f = setup({ [path]: body });
    const spy = vi.spyOn(ArtifactStore.prototype, 'read');
    const digest = createHash('sha256');
    let scanned = 0;
    let offsetBytes = 0;
    for (let page = 0; page < 64; page++) {
      const args = { path, offsetBytes, maxBytes: PROJECT_LIMITS.readBytes };
      const result =
        page % 2
          ? executeWorkspaceTool(f.data, f.revisionHash, {
              name: 'workspace.read',
              arguments: args,
            })
          : executeProjectTool(f.data, f.base, { name: 'project.read', arguments: args });
      if (result.payload.kind !== 'read') throw Error('expected file page');
      expect(result.payload.offsetBytes).toBe(offsetBytes);
      expect(result.sourceRefs).toEqual([
        {
          path,
          artifactHash: f.fileHash(path),
          offsetBytes,
          lengthBytes: PROJECT_LIMITS.readBytes,
        },
      ]);
      expect(result.scannedBytes).toBe(
        page === 0 ? body.length : PROJECT_LIMITS.readBytes + Number(page < 63),
      );
      scanned += result.scannedBytes;
      digest.update(result.payload.text);
      offsetBytes += result.payload.bytesRead;
      expect(result.nextOffsetBytes).toBe(page === 63 ? null : offsetBytes);
    }
    expect(offsetBytes).toBe(body.length);
    expect(digest.digest('hex')).toBe(f.fileHash(path));
    expect(scanned).toBe(2 * body.length - PROJECT_LIMITS.readBytes + 62);
    expect(spy.mock.calls.filter(([value]) => value === f.fileHash(path))).toHaveLength(1);
  });

  it('never trusts a continuation in a different store or after artifact replacement or deletion', () => {
    const path = 'book.txt';
    const body = '你好😀'.repeat(8192);
    const one = setup({ [path]: body });
    const two = setup({ [path]: body });
    const read = (f: typeof one, offsetBytes: number) =>
      executeWorkspaceTool(f.data, f.revisionHash, {
        name: 'workspace.read',
        arguments: { path, offsetBytes, maxBytes: 1024 },
      });
    const first = read(one, 0);
    expect(first.scannedBytes).toBe(Buffer.byteLength(body));
    expect(first.nextOffsetBytes).toBe(1023);
    expect(read(one, 1023).scannedBytes).toBe(1025);
    expect(read(one, 1024).status).toBe('INVALID_REQUEST');
    expect(read(two, 1023).scannedBytes).toBe(Buffer.byteLength(body));
    const target = one.artifacts.pathFor(one.fileHash(path));
    fs.writeFileSync(target, 'x'.repeat(Buffer.byteLength(body)));
    fs.utimesSync(target, 1000, 1000);
    expect(() => read(one, 1023)).toThrow(/ARTIFACT_CORRUPT/);
    fs.unlinkSync(two.artifacts.pathFor(two.fileHash(path)));
    expect(() => read(two, 1023)).toThrow();
  });

  it('pages every byte of a greater-than-preview-limit file for independent review of both sides', () => {
    const content = '\ufeff' + '你好😀\r\n'.repeat(30000) + 'THE_END';
    const f = setup({ 'large.txt': content });
    const result = f.edit([
      {
        op: 'replace',
        path: 'large.txt',
        expectedHash: f.fileHash('large.txt'),
        oldText: 'THE_END',
        newText: 'CHANGED',
      },
    ]);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    for (const side of ['BASE', 'HEAD'] as const) {
      let offsetBytes = 0,
        actual = '';
      for (;;) {
        const page = readWorkspaceFile(f.data, result.payload.nextRevisionHash, {
          path: 'large.txt',
          side,
          offsetBytes,
        });
        expect(page.fileBytes).toBeGreaterThan(256 * 1024);
        expect(page.bytesRead).toBeLessThanOrEqual(16384);
        expect(page.artifactHash).toBe(
          side === 'BASE' ? f.fileHash('large.txt') : result.payload.changes[0]!.afterHash,
        );
        actual += page.text;
        if (page.nextOffsetBytes === null) break;
        expect(page.nextOffsetBytes).toBeGreaterThan(offsetBytes);
        offsetBytes = page.nextOffsetBytes;
      }
      expect(actual).toBe(side === 'BASE' ? content : content.replace('THE_END', 'CHANGED'));
    }
    const editedRevision = result.payload.nextRevisionHash;
    expect(() =>
      readWorkspaceFile(f.data, editedRevision, {
        path: 'large.txt',
        side: 'HEAD',
        offsetBytes: 1,
      }),
    ).toThrow('INVALID_UTF8_OFFSET');
  });
  it('distinguishes an absent side from an empty existing file and corrupt review data', () => {
    const f = setup({ empty: '' });
    expect(
      readWorkspaceFile(f.data, f.revisionHash, { path: 'empty', side: 'BASE' }),
    ).toMatchObject({ missing: false, fileBytes: 0, text: '', artifactHash: f.fileHash('empty') });
    expect(
      readWorkspaceFile(f.data, f.revisionHash, { path: 'absent', side: 'HEAD' }),
    ).toMatchObject({ missing: true, artifactHash: null });
    fs.writeFileSync(f.artifacts.pathFor(f.fileHash('empty')), 'bad');
    expect(() =>
      readWorkspaceFile(f.data, f.revisionHash, { path: 'empty', side: 'BASE' }),
    ).toThrow('ARTIFACT_CORRUPT');
  });
  it('retains every change when a full batch of long paths exceeds the duplicate source index budget', () => {
    const directory = Array.from({ length: 4 }, (_, index) => String(index).repeat(240)).join('/');
    const files = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`${directory}/file-${index}`, `old-${index}`]),
    );
    const f = setup(files);
    const result = f.edit(
      Object.keys(files).map((path) => ({
        op: 'write',
        path,
        expectedHash: f.fileHash(path),
        content: 'new',
      })),
    );
    expect(result.status).toBe('OK');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768);
    if (result.payload.kind !== 'edit') throw new Error('Expected edit');
    expect(result.payload.changes).toHaveLength(16);
    expect(loadWorkspaceRevision(f.data, result.payload.nextRevisionHash).changes).toEqual(
      result.payload.changes,
    );
  });
});
