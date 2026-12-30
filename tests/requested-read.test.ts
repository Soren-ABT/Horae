import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { readCoverage, copyRequirement } from '../packages/kernel/src/read-proof.js';
import { requestedRead } from '../packages/kernel/src/read-request.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import type { ArtifactStore } from '../packages/storage/src/index.js';

describe('literal single-source read obligations', () => {
  it.each([
    [
      '请读取 source.md，告诉我文件里唯一一行的完整内容。只能根据实际读取的结果作答。禁止写入。',
      'source.md',
    ],
    ['请先读取 “目录/源 文件.md”，给出要点。', '目录/源 文件.md'],
    ['Read the file hello-world.cpp and tell me what it does.', 'hello-world.cpp'],
    ['Please read "src/hello world.txt". Do not write.', 'src/hello world.txt'],
  ])('recognizes %s', (goal, path) =>
    expect(requestedRead(goal)).toMatchObject({ path, readOnly: true }),
  );
  it.each([
    'Read task-input.json with objects.read. Sum the ledger.',
    'Read "entry.txt" using `objects.read`.',
    'Read sample.csv via objects.read',
    '请读取 data.json，使用 objects.read。',
  ])('keeps a named task object out of the workspace read checklist for %s', (goal) => {
    expect(requestedRead(goal)).toBeUndefined();
  });
  it.each([
    'Read task-input.json with project.read.',
    'Read task-input.json with workspace.read and summarize.',
    'Read task-input.json with objects.read.more',
    'Read task-input.json. Compare the result with objects.read.',
    'Read task-input.json with objectsXread.',
    'Read task-input.json with `objects.read.',
    'Read task-input.json with objects.read`.',
  ])('preserves the original file obligation for %s', (goal) => {
    expect(requestedRead(goal)).toEqual({
      path: 'task-input.json',
      language: 'en',
      readOnly: true,
    });
  });
  it('separates a requested copy from its immutable source', () => {
    expect(
      requestedRead(
        '请先读取 source.md，再创建 copy.md，逐字复制 source.md 的完整内容，保留末尾换行。不要改动其他文件。',
      ),
    ).toEqual({ path: 'source.md', language: 'zh', copyTo: 'copy.md' });
    expect(requestedRead('Read source.txt, then create copy.md as a verbatim copy.')).toEqual({
      path: 'source.txt',
      copyTo: 'copy.md',
      language: 'en',
    });
  });
  it.each([
    'Do not read source.txt.',
    'Read ../x.txt',
    'Read /tmp/file.md',
    'Read src.ts if possible',
    'How to read abc.md?',
    'Read abc.md and edit main.md.',
    'Read abc.md and write a summary to x.txt.',
    'Read source.md lines 5-10',
    '请翻译“读取 abc.txt”',
    '不要读取 report.md',
    '请读取 data.md 的前2行',
    '先读取 "a.md"，然后修改它。',
    '示例：读取 foo.txt',
    '请先读取 source.md，再创建 copy.md，不要逐字复制 source.md。',
    'Read "example.txt" and create a new report.',
    '\x60read test.txt\x60',
    'Read a.txt and b.txt',
  ])('does not impose a whole-file or copy check on %s', (goal) =>
    expect(requestedRead(goal)).toBeUndefined(),
  );
});

function proof(workspace: boolean, body = 'αβγδ') {
  const path = 'source.md',
    db = new Map<string, Buffer>();
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const put = (s: string) => {
    db.set(hash(s), Buffer.from(s));
    return hash(s);
  };
  const artifacts = {
    read: (key: string) => {
      const value = db.get(key);
      if (!value) throw Error('absent');
      return value;
    },
  } as unknown as ArtifactStore;
  const entry = { path, size: Buffer.byteLength(body), artifactHash: put(body) };
  const page = (offset: number, length: number) => {
    const end = offset + length,
      truncated = end < entry.size;
    const call = {
      name: workspace ? 'workspace.read' : 'project.read',
      arguments: { path, offsetBytes: offset, maxBytes: Math.max(length, 1) },
    };
    const binding = {
      snapshotId: 'copy',
      manifestHash: hash('manifest'),
      ...(workspace && { workspaceId: 'workspace', revisionHash: hash('head') }),
    };
    const result = {
      ...binding,
      status: 'OK',
      truncated,
      nextCursor: null,
      nextOffsetBytes: truncated ? end : null,
      scannedBytes: entry.size,
      sourceRefs: [
        { path, artifactHash: entry.artifactHash, offsetBytes: offset, lengthBytes: length },
      ],
      payload: {
        kind: 'read',
        path,
        text: Buffer.from(body).subarray(offset, end).toString('utf8'),
        offsetBytes: offset,
        bytesRead: length,
      },
    };
    const id = 'r' + offset + '-' + length,
      attemptId = 'a' + id,
      argsHash = hash(canonicalJson(call)),
      resultArtifactHash = put(canonicalJson(result));
    const proof = {
      version: 1,
      requestId: id,
      attemptId,
      argsHash,
      ...binding,
      resultArtifactHash,
      executorVersion: workspace ? 'workspace-v1' : 'project-readonly-v1',
    };
    return {
      id,
      call,
      ...binding,
      state: 'SUCCEEDED',
      resultStatus: 'OK',
      attemptId,
      argsHash,
      resultArtifactHash,
      receiptArtifactHash: put(canonicalJson(proof)),
    } as UserToolRequest;
  };
  return { entry, page, db, artifacts };
}

describe.each([true, false])('read coverage with workspace=%s', (ws) => {
  it('needs continuous byte coverage and matching identity, including an empty file', () => {
    const { entry, page, artifacts } = proof(ws);
    const first = page(0, 4),
      tail = page(6, 2);
    expect(readCoverage(artifacts, entry, [tail, first, first])).toEqual({
      confirmed: false,
      offset: 4,
    });
    expect(readCoverage(artifacts, entry, [tail, page(2, 4), first])).toEqual({
      confirmed: true,
      offset: 8,
    });
    expect(readCoverage(artifacts, entry, [page(0, 8)])).toEqual({ confirmed: true, offset: 8 });
    const empty = proof(ws, '');
    expect(readCoverage(empty.artifacts, empty.entry, []).confirmed).toBe(false);
    expect(readCoverage(empty.artifacts, empty.entry, [empty.page(0, 0)]).confirmed).toBe(true);
  });
  it('never uses a stale file, wrong attempt, malformed page or changed bytes', () => {
    const { entry, page, artifacts, db } = proof(ws);
    const r = page(0, 8);
    for (const bad of [
      { id: 'other' },
      { attemptId: 'other' },
      { state: 'UNKNOWN' as const },
      { snapshotId: 'prior' },
      { manifestHash: '0'.repeat(64) },
      { resultArtifactHash: '0'.repeat(64) },
      { receiptArtifactHash: '' },
    ]) {
      expect(readCoverage(artifacts, entry, [{ ...r, ...bad } as UserToolRequest]).confirmed).toBe(
        false,
      );
    }
    expect(readCoverage(artifacts, { ...entry, artifactHash: '0'.repeat(64) }, [r]).confirmed).toBe(
      false,
    );
    db.set(r.resultArtifactHash!, Buffer.from('{}'));
    expect(readCoverage(artifacts, entry, [r]).confirmed).toBe(false);
  });
});
it('pins the verified source bytes for an explicit copy only', () => {
  const { entry, artifacts } = proof(true, 'source\r\n');
  const proposed = { paths: ['out.md'], locale: 'zh' as const };
  const check = {
    tool: 'workspace.read' as const,
    path: entry.path,
    language: 'zh' as const,
    offsetBytes: entry.size,
    sourceHash: entry.artifactHash,
    copyTo: 'out.md',
  };
  expect(copyRequirement(proposed, { ...check, state: 'confirmed' }, artifacts)).toMatchObject({
    expected: entry.artifactHash,
    exactText: 'source\r\n',
  });
  expect(copyRequirement(proposed, { ...check, state: 'partial' }, artifacts)).toEqual(proposed);
  expect(
    copyRequirement(proposed, { ...check, copyTo: 'another.md', state: 'confirmed' }, artifacts),
  ).toEqual(proposed);
});
