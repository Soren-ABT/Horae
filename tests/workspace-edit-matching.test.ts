import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';
import { ProjectManifestSchema } from '../packages/contracts/src/project.js';
import type { WorkspaceEdit } from '../packages/contracts/src/workspace.js';
import { approvalEditPreview } from '../packages/kernel/src/approval-edit-preview.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import {
  createWorkspaceRevision,
  editedContent,
  executeWorkspaceTool,
} from '../packages/workspaces/src/index.js';

const path = 'draft.tex';
const hash = (body: string) => createHash('sha256').update(body).digest('hex');

function replace(original: string, oldText: string, newText = 'corrected') {
  return { op: 'replace' as const, path, expectedHash: hash(original), oldText, newText };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function workspace(original: string) {
  const root = mkdtempSync(join(tmpdir(), 'horae-workspace-match-'));
  const artifacts = new ArtifactStore(root);
  cleanups.push(() => {
    artifacts.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { hash: artifactHash, size } = artifacts.put(original);
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt: '2026-12-16T00:00:00.000Z',
    consistency: 'per-file-capture',
    entries: [{ path, artifactHash, size }],
    totalBytes: size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  });
  const { revisionHash } = createWorkspaceRevision(root, 'match', {
    id: 'base',
    label: 'File matching',
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt: manifest.createdAt,
    fileCount: 1,
    totalBytes: size,
    excludedCount: 0,
    partial: false,
    policyVersion: manifest.policyVersion,
  });
  const call = (edits: WorkspaceEdit[]) => ({
    name: 'workspace.edit' as const,
    arguments: { expectedRevisionHash: revisionHash, edits },
  });
  return {
    artifacts,
    edit: (...edits: WorkspaceEdit[]) => executeWorkspaceTool(root, revisionHash, call(edits)),
    preview: (...edits: WorkspaceEdit[]) =>
      approvalEditPreview(
        { taskId: 'task', approvalId: 'approval', path },
        {
          reviewSubject: () =>
            ({
              descriptor: { call: call(edits), resourceRevisionHash: revisionHash },
            }) as ApprovalRequest,
        },
        artifacts,
      ),
  };
}

describe('versioned workspace replacement', () => {
  function patch(original: string, ...edits: [string, string][]) {
    const hunks = edits.map(([oldText, newText]) => ({ oldText, newText }));
    return { op: 'patch' as const, path, expectedHash: hash(original), hunks };
  }

  it('checks every file version against the original manifest before preview or scanning', () => {
    const body = 'abc';
    const f = workspace(body);
    const first = patch(body, ['abc', 'unpublished']);
    const stale = { ...first, path: 'missing.txt' };
    expect(f.preview(first, stale)).toEqual({ status: 'conflict' });
    expect(f.edit(first, stale)).toMatchObject({
      status: 'CONFLICT',
      scannedBytes: 0,
      payload: {
        code: 'WORKSPACE_FILE_CONFLICT',
        message: expect.stringMatching(/edit 2 .*workspace\.list/),
      },
    });
    expect(() => f.artifacts.read(hash('unpublished'))).toThrow();
    expect(f.edit({ ...first, expectedHash: hash('stale') }).payload).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
      message: expect.stringContaining('workspace.read'),
    });
  });

  it('previews and applies out-of-order hunks against one original and scans the file once', () => {
    const before = '\uFEFF引言\r\nalpha\r\nbeta\r\n尾声\r\n';
    const after = '\uFEFF引言\r\nbeta\r\nalpha\r\n尾声\r\n';
    const f = workspace(before);
    const edit = patch(before, ['beta\n', 'alpha\n'], ['alpha\n', 'beta\n']);
    expect(f.preview(edit)).toEqual({ status: 'ready', before, after });
    expect(f.edit(edit)).toMatchObject({
      status: 'OK',
      scannedBytes: Buffer.byteLength(before),
      payload: {
        kind: 'edit',
        writtenBytes: Buffer.byteLength(after),
        changes: [{ path, beforeHash: hash(before), afterHash: hash(after) }],
      },
    });
    expect(f.artifacts.read(hash(after)).toString()).toBe(after);
    expect(f.artifacts.read(hash(before)).toString()).toBe(before);
    expect(f.edit({ ...edit, expectedHash: hash(after) }).payload).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
    });
  });

  it.each([
    ['abcdef', 'abc', 'new', 'new', /hunk 2 .*0 matches/],
    ['abc aa', 'bc', 'z', 'a', /hunk 2 .*3 matches/],
    ['abcdef', 'cde', 'z', 'bcd', /hunk 2 overlaps hunk 1/],
    ['abcdef', 'abc', 'z', 'abc', /hunk 2 overlaps hunk 1/],
    ['a\r\nb', 'b', 'z', 'a\r', /hunk 2 splits a CRLF/],
  ] as const)(
    'rejects a conflict in %j without publishing any batch member',
    (body, oldText, newText, conflict, message) => {
      const f = workspace(body);
      const edit = patch(body, [oldText, newText], [conflict, 'sensitive']);
      expect(f.preview(edit)).toEqual({ status: 'conflict' });
      const result = f.edit(
        { op: 'create', path: 'other.txt', expectedHash: null, content: 'unpublished' },
        edit,
      );
      expect(result).toMatchObject({
        status: 'CONFLICT',
        scannedBytes: Buffer.byteLength(body),
        payload: { code: 'WORKSPACE_PATCH_CONFLICT', message: expect.stringMatching(message) },
      });
      expect(JSON.stringify(result)).not.toContain('sensitive');
      expect(() => f.artifacts.read(hash('unpublished'))).toThrow();
      expect(f.artifacts.read(hash(body)).toString()).toBe(body);
    },
  );

  it('retains one edit per path and bounds patch size before reading any file', () => {
    const body = 'abc';
    const f = workspace(body);
    const edit = patch(body, ['a', 'one']);
    for (const result of [
      f.edit(patch(body)),
      f.edit(patch(body, ['', 'bad'])),
      f.edit({ ...edit, hunks: Array(17).fill(edit.hunks[0]) }),
      f.edit(edit, patch(body, ['c', 'two'])),
      f.edit(edit, { ...edit, path: 'DRAFT.TEX' }),
    ])
      expect(result).toMatchObject({ status: 'INVALID_REQUEST', scannedBytes: 0 });
    expect(f.edit(patch(body, ['abc', '中'.repeat(22000)]))).toMatchObject({
      status: 'LIMIT_EXCEEDED',
      scannedBytes: 0,
      payload: { code: 'WORKSPACE_CALL_LIMIT' },
    });
  });

  it.each([
    ['\uFEFF甲\r\n乙\n丙', '\n乙', '\r\n乙', '后', '\uFEFF甲后\n丙'],
    ['甲\r\n乙\n丙', '甲\r', '甲\r\n', '前', '前乙\n丙'],
    ['甲\r\n乙', '甲\r', '甲\r\n', '前\r\n', '前\r\n乙'],
    ['甲\r\n乙\r\n丙', '\n乙\r\n', '\r\n乙\r\n', '后', '甲后丙'],
  ])(
    'refuses a split CRLF consistently for a single replacement in %j',
    (body, bad, full, next, after) => {
      const f = workspace(body);
      const edit = replace(body, bad, next);
      expect(editedContent(edit, Buffer.from(body))).toEqual({
        matched: false,
        count: 1,
        splitCRLF: true,
      });
      expect(f.preview(edit)).toEqual({ status: 'conflict' });
      const result = f.edit(
        { op: 'create', path: 'other.txt', expectedHash: null, content: 'unpublished' },
        edit,
      );
      expect(result).toMatchObject({
        status: 'CONFLICT',
        payload: {
          code: 'WORKSPACE_REPLACE_SPLITS_CRLF',
          message: expect.stringMatching(/Edit 2 in the batch splits a CRLF.*Nothing was applied/),
        },
      });
      expect(() => f.artifacts.read(hash('unpublished'))).toThrow();
      expect(f.artifacts.read(hash(body))).toEqual(Buffer.from(body));
      const corrected = replace(body, full, next);
      expect(f.preview(corrected)).toEqual({ status: 'ready', before: body, after });
      expect(f.edit(corrected)).toMatchObject({
        status: 'OK',
        payload: { changes: [{ path, beforeHash: hash(body), afterHash: hash(after) }] },
      });
    },
  );

  it.each([
    ['甲\r\n乙\n丙', '甲\r\n乙\n丙'],
    ['\n甲\r\n乙', '\n甲\r\n乙'],
    ['\uFEFF甲\r\n乙\n丙', '\uFEFF甲\r\n乙\n丙'],
    ['\uFEFF甲\r\n乙\n丙', '甲\r\n乙\n丙'],
    ['甲\r\n乙\n丙', '\uFEFF甲\r\n乙\n丙'],
    ['\uFEFF甲\r\n\uFEFF乙\n丙', '甲\r\n\uFEFF乙\n丙'],
    ['\uFEFF\uFEFF甲\r\n乙\n丙', '\uFEFF\uFEFF甲\r\n乙\n丙'],
  ])('leaves an unchanged body and its original line endings intact in %j', (body, content) => {
    const f = workspace(body);
    const same = { op: 'write' as const, path, expectedHash: hash(body), content };
    expect(f.preview(same)).toEqual({ status: 'ready', before: body, after: body });
    expect(f.edit(same)).toMatchObject({
      status: 'CONFLICT',
      payload: { code: 'WORKSPACE_NO_CHANGE' },
    });
    const created = {
      op: 'create' as const,
      path: 'other.txt',
      expectedHash: null,
      content: 'changed',
    };
    const result = f.edit(same, created);
    expect(result).toMatchObject({
      status: 'OK',
      payload: {
        changes: [{ path: created.path, beforeHash: null, afterHash: hash(created.content) }],
        writtenBytes: Buffer.byteLength(body) + Buffer.byteLength(created.content),
      },
    });
    expect(f.artifacts.read(hash(body))).toEqual(Buffer.from(body));
  });

  it('treats only the first BOM as metadata and still validates every no-op anchor', () => {
    const body = '\uFEFF\uFEFF甲\r\n乙';
    const before = Buffer.from(body);
    for (const edit of [replace(body, '乙', '乙'), patch(body, ['甲', '甲'], ['乙', '乙'])]) {
      const result = editedContent(edit, before);
      expect(result).toEqual({ matched: true, bytes: before });
      if (result.matched) expect(result.bytes).not.toBe(before);
    }
    expect(editedContent(replace(body, 'missing', 'missing'), before)).toEqual({
      matched: false,
      count: 0,
    });
    expect(editedContent(patch(body, ['甲', '甲'], ['甲', '甲']), before)).toMatchObject({
      matched: false,
      overlaps: 1,
    });
    const mixed = '\uFEFF甲\r\n\uFEFF乙\n';
    const removeInner = {
      op: 'write' as const,
      path,
      expectedHash: hash(mixed),
      content: '\uFEFF甲\r\n乙\n',
    };
    expect(editedContent(removeInner, Buffer.from(mixed))).toEqual({
      matched: true,
      bytes: Buffer.from('\uFEFF甲\n乙\n'),
    });
  });

  it.each([
    ['\uFEFF\uFEFF甲\r\n乙', '\uFEFF\uFEFF甲\r\n新\r\n段'],
    ['\uFEFF\uFEFF\uFEFF甲\n乙', '\uFEFF\uFEFF\uFEFF甲\n新\n段'],
    ['\uFEFF\uFEFF甲\r\n字\n乙', '\uFEFF\uFEFF甲\r\n字\n新\n段'],
    ['\uFEFF甲\r\n乙', '\uFEFF甲\r\n新\r\n段'],
  ])('keeps body U+FEFF outside the selected range in %j', (before, after) => {
    for (const edit of [
      replace(before, '乙', '新\n段'),
      patch(before, ['乙', '新\n段'], ['甲', '甲']),
    ]) {
      expect(editedContent(edit, Buffer.from(before))).toEqual({
        matched: true,
        bytes: Buffer.from(after),
      });
    }
  });

  it('permits explicitly replacing the character after the first file marker', () => {
    const body = '\uFEFF\uFEFF甲\r\n乙';
    const retain = patch(body, ['乙', '后'], ['\uFEFF甲', '\uFEFF前']);
    expect(editedContent(retain, Buffer.from(body))).toEqual({
      matched: true,
      bytes: Buffer.from('\uFEFF\uFEFF前\r\n后'),
    });
    const edit = patch(body, ['乙', '后'], ['\uFEFF甲', '前']);
    expect(editedContent(edit, Buffer.from(body))).toEqual({
      matched: true,
      bytes: Buffer.from('\uFEFF前\r\n后'),
    });
  });

  it('previews and hashes the same BOM and CRLF bytes for LF and CRLF inputs', () => {
    const original = '\uFEFF前言\r\n第一行\r\n第二行\r\n尾声';
    const after = '\uFEFF前言\r\n新段\r\n下一行\r\n尾声';
    const f = workspace(original);
    const lf = replace(original, '第一行\n第二行', '新段\n下一行');
    const crlf = replace(original, '第一行\r\n第二行', '新段\r\n下一行');
    expect(f.preview(lf)).toEqual({ status: 'ready', before: original, after });
    expect(f.preview(crlf)).toEqual(f.preview(lf));
    const result = f.edit(lf);
    expect(result).toMatchObject({
      status: 'OK',
      payload: {
        kind: 'edit',
        changes: [{ path, beforeHash: hash(original), afterHash: hash(after) }],
      },
    });
    expect(f.edit(crlf)).toEqual(result);
    expect(f.artifacts.read(hash(original))).toEqual(Buffer.from(original));
    expect(f.artifacts.read(hash(after))).toEqual(Buffer.from(after));
  });

  it.each([
    ['first\r\nlast', '\nlast', '', 'first'],
    ['first\r\nlast', '\n', ' ', 'first last'],
    ['\uFEFFfirst\r\nlast\r\n', 'first\nlast\n', 'end\n', '\uFEFFend\r\n'],
    ['\uFEFFa\r\nb\na\nb', 'a\nb', 'changed', '\uFEFFa\r\nb\nchanged'],
    ['\uFEFFa\r\nb\na\nb', 'a\r\nb', 'changed', '\uFEFFchanged\na\nb'],
  ])('preserves untouched bytes when matching %j with %j', (body, needle, newText, after) => {
    expect(editedContent(replace(body, needle, newText), Buffer.from(body))).toEqual({
      matched: true,
      bytes: Buffer.from(after),
    });
  });

  it.each([
    ['first\r\nlast\nmixed', 'first\nlast'],
    ['\nfirst\r\nlast', 'first\nlast'],
    ['first\r\nlast\rlone', 'first\nlast'],
    ['first\nlast', 'first\r\nlast'],
    ['first  \r\nlast', 'first\nlast'],
    ['“title”—text', '"title"-text'],
  ])('does not guess mixed endings, spacing or punctuation in %j', (body, needle) => {
    expect(editedContent(replace(body, needle), Buffer.from(body))).toEqual({
      matched: false,
      count: 0,
    });
  });

  it.each([
    ['aaa', 'aa', 2],
    ['ababa', 'aba', 2],
    ['😀😀😀😀', '😀😀', 3],
    ['a\r\na\r\na\r\n', 'a\na', 2],
    ['head\r\nbody\r\nhead\r\nbody', 'head\nbody', 2],
  ])('rejects all ambiguous matches in %j, including overlaps', (body, needle, count) => {
    const f = workspace(body);
    const edit = replace(body, needle);
    expect(f.preview(edit)).toEqual({ status: 'conflict' });
    expect(f.edit(edit)).toMatchObject({
      status: 'CONFLICT',
      payload: {
        code: 'WORKSPACE_REPLACE_NOT_UNIQUE',
        message: expect.stringContaining(count + ' matches'),
      },
    });
    expect(f.edit(edit).payload).toMatchObject({
      message: expect.stringContaining('surrounding lines'),
    });
  });

  it('counts a long repetitive needle without allocating every match', () => {
    const body = 'x'.repeat(1048576);
    const needle = 'x'.repeat(60000);
    expect(editedContent(replace(body, needle), Buffer.from(body))).toEqual({
      matched: false,
      count: body.length - needle.length + 1,
    });
  });

  it('identifies the failed batch item without publishing a partial batch or quoting its input', () => {
    const body = 'first\r\nsecond';
    const f = workspace(body);
    const edit = replace(body, 'missing private text');
    const result = f.edit(
      { op: 'create', path: 'other.txt', expectedHash: null, content: 'unpublished' },
      edit,
    );
    expect(result).toMatchObject({
      status: 'CONFLICT',
      payload: {
        code: 'WORKSPACE_REPLACE_NOT_UNIQUE',
        message: expect.stringMatching(/Edit 2 .*0 matches.*workspace\.read/),
      },
    });
    expect(JSON.stringify(result)).not.toContain(edit.oldText);
    expect(() => f.artifacts.read(hash('unpublished'))).toThrow();
    expect(f.edit({ ...edit, expectedHash: 'f'.repeat(64) }).payload).toMatchObject({
      code: 'WORKSPACE_FILE_CONFLICT',
    });
  });
});
