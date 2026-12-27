import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { snapshotContent, snapshotDisclosure } from '../packages/kernel/src/coding-chat-content.js';
import type { ContextSourceRef } from '../packages/contracts/src/context-runtime.js';
import type { ArtifactStore } from '../packages/storage/src/index.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const path = 'src/测试.ts',
  text = '// literal "payload":{"id":1}\r\nconst s = "🌱 \\@42";\n';
const size = Buffer.byteLength(text);
const file = { path, artifactHash: sha(text) };
const identity = { manifestHash: sha('frozen'), snapshotId: 'snapshot', status: 'OK' };
const options = { ...identity, truncated: false, nextCursor: null, nextOffsetBytes: null };
const read = {
  ...options,
  scannedBytes: size,
  sourceRefs: [{ ...file, offsetBytes: 0, lengthBytes: size }],
  payload: { kind: 'read', path, text, bytesRead: size, offsetBytes: 0 },
};
const list = {
  ...options,
  scannedBytes: 0,
  sourceRefs: [file],
  payload: { kind: 'list', entries: [{ ...file, size }] },
};
const observation = (body: typeof read | typeof list, delta: object = {}) => {
  const content = JSON.stringify({ ...body, ...delta });
  return {
    ...identity,
    requestId: 'request-id',
    authority: 'untrusted-source-evidence',
    recalled: false,
    name: 'project.' + body.payload.kind,
    content,
    resultArtifactHash: sha(content),
  };
};

it('retains complete project bytes with an exact source offset and a unique occurrence of every file digest', () => {
  for (const body of [list, read]) {
    const row = observation(body);
    const refs = new Set<string>();
    const out = snapshotContent(row, body === read ? { path } : {}, refs)!;
    expect(out.length).toBeLessThan(row.content.length);
    expect(JSON.parse(out)).toMatchObject({
      status: 'OK',
      payload: body.payload,
      truncated: false,
    });
    expect(out.split(file.artifactHash)).toHaveLength(2);
    expect(out).not.toContain(identity.manifestHash);
    const raw: ContextSourceRef = {
      id: row.requestId,
      kind: 'tool',
      exposure: 'CONTENT',
      artifactHash: row.resultArtifactHash,
      contentHash: row.resultArtifactHash,
      offsetBytes: 0,
      lengthBytes: Buffer.byteLength(row.content),
    };
    let written = '';
    const artifacts = {
      read: (hash: string) => {
        expect(hash).toBe(row.resultArtifactHash);
        return Buffer.from(row.content);
      },
      put: (value: string) => {
        written = value;
        return { hash: sha(value) };
      },
    } as unknown as ArtifactStore;
    const view = snapshotDisclosure(raw, refs, artifacts)!;
    expect(written).toBe(JSON.stringify(body.payload));
    expect(out).toContain(written);
    expect(view.contentHash).toBe(sha(written));
    expect(view.artifactHash).toBe(row.resultArtifactHash);
    expect(
      Buffer.from(row.content)
        .subarray(view.offsetBytes, view.offsetBytes + view.lengthBytes)
        .toString('utf8'),
    ).toBe(written);
    expect(raw.contentHash).toBe(raw.artifactHash);
    expect(snapshotDisclosure({ ...raw, id: 'different' }, refs, artifacts)).toBeUndefined();
    expect(snapshotDisclosure({ ...raw, exposure: 'REFERENCE' }, refs, artifacts)).toBeUndefined();
    expect(snapshotDisclosure(raw, new Set(), artifacts)).toBeUndefined();
  }
});

it('keeps the original envelope for partial pages, unverifiable files, unrecognized metadata and mixed scopes', () => {
  const refs = new Set<string>();
  for (const delta of [
    { status: 'ERROR' },
    { truncated: true },
    { nextCursor: 1 },
    { nextOffsetBytes: 15 },
    { scannedBytes: size + 1 },
    { snapshotId: 'other' },
    { manifestHash: sha('other') },
    { newField: 'required' },
    { sourceRefs: [] },
    { sourceRefs: [{ ...read.sourceRefs[0], artifactHash: sha('other') }] },
    { payload: { ...read.payload, text: text + ' ' } },
    { payload: { ...read.payload, offsetBytes: 1 } },
  ])
    expect(snapshotContent(observation(read, delta), { path }, refs)).toBeUndefined();
  for (const args of [{ path: 'other' }, { path, maxBytes: size - 1 }, { path, offsetBytes: 1 }])
    expect(snapshotContent(observation(read), args, refs)).toBeUndefined();
  for (const delta of [
    { recalled: true },
    { workspaceId: 'w' },
    { name: 'workspace.read' },
    { authority: 'user' },
    { resultArtifactHash: sha('other') },
    { contentReference: 'pointer' },
  ])
    expect(snapshotContent({ ...observation(read), ...delta }, { path }, refs)).toBeUndefined();
  expect(snapshotContent(observation(list), { cursor: 1 }, refs)).toBeUndefined();
  expect(snapshotContent(observation(list, { sourceRefs: [] }), {}, refs)).toBeUndefined();
  expect(
    snapshotContent(observation(list, { sourceRefs: [{ ...file, path: 'other' }] }), {}, refs),
  ).toBeUndefined();
  expect(refs.size).toBe(0);
});

it('keeps a current workspace listing with each path and file digest exactly once', () => {
  const workspaceId = 'live',
    revisionHash = sha('current');
  const row = (delta: object = {}) => {
    const content = canonicalJson({ ...list, workspaceId, revisionHash, ...delta });
    return {
      ...observation(list),
      name: 'workspace.list',
      workspaceId,
      revisionHash,
      resultRevisionHash: revisionHash,
      content,
      resultArtifactHash: sha(content),
    };
  };
  const result = snapshotContent(row(), { cursor: 0, limit: 10 })!;
  expect(JSON.parse(result)).toEqual({
    status: 'OK',
    payload: list.payload,
    manifestHash: identity.manifestHash,
    revisionHash,
    truncated: false,
  });
  expect(result.split(file.artifactHash)).toHaveLength(2);
  for (const delta of [
    { truncated: true },
    { nextCursor: 1 },
    { sourceRefs: [] },
    { sourceRefs: [{ ...file, path: 'other' }] },
    { scannedBytes: 1 },
    { workspaceId: 'other' },
    { revisionHash: sha('old') },
    { snapshotId: 'other' },
  ]) {
    expect(snapshotContent(row(delta), {})).toBeUndefined();
  }
  expect(snapshotContent(row(), { cursor: 1 })).toBeUndefined();
  expect(snapshotContent({ ...row(), name: 'workspace.read' }, { path })).toBeUndefined();
});

it('restores every byte of a complete workspace result from its stable grant, preserving all live hashes', () => {
  const workspaceId = 'current',
    revisionHash = sha('revision');
  const body = { ...read, workspaceId, revisionHash };
  function row(patch: object = {}) {
    const content = canonicalJson({ ...body, ...patch });
    return {
      ...observation(read),
      name: 'workspace.read',
      workspaceId,
      revisionHash,
      resultRevisionHash: revisionHash,
      content,
      resultArtifactHash: sha(content),
    };
  }
  const r = row(),
    refs = new Set<string>();
  const result = snapshotContent(r, { path }, refs)!;
  const value = JSON.parse(result);
  expect(value).toEqual({
    payload: read.payload,
    sourceRefs: read.sourceRefs,
    status: 'OK',
    truncated: false,
    revisionHash,
    manifestHash: identity.manifestHash,
  });
  expect(
    canonicalJson({
      ...value,
      snapshotId: identity.snapshotId,
      workspaceId,
      scannedBytes: value.payload.bytesRead,
      nextCursor: null,
      nextOffsetBytes: null,
    }),
  ).toBe(r.content);
  expect(Buffer.byteLength(result)).toBeLessThan(Buffer.byteLength(r.content));
  const artifacts = {
    read: () => Buffer.from(r.content),
    put: (text: string) => ({ hash: sha(text) }),
  } as unknown as ArtifactStore;
  const src = snapshotDisclosure(
    {
      kind: 'tool',
      exposure: 'CONTENT',
      id: r.requestId,
      artifactHash: r.resultArtifactHash,
      contentHash: r.resultArtifactHash,
      offsetBytes: 0,
      lengthBytes: Buffer.byteLength(r.content),
    },
    refs,
    artifacts,
  )!;
  const range = Buffer.from(r.content)
    .subarray(src.offsetBytes, src.offsetBytes + src.lengthBytes)
    .toString();
  expect(range).toEqual(canonicalJson(read.payload));
  expect(sha(range)).toEqual(src.contentHash);
  const untouched = new Set<string>();
  for (const patch of [
    { workspaceId: 'other' },
    { revisionHash: sha('old') },
    { truncated: true },
    { nextCursor: 9 },
    { nextOffsetBytes: 1 },
    { scannedBytes: size + 1 },
    { sourceRefs: [] },
    { unexpected: true },
    { snapshotId: 'other' },
    { manifestHash: sha('changed') },
    { payload: { ...read.payload, offsetBytes: 1 } },
    { sourceRefs: [{ ...read.sourceRefs[0], artifactHash: sha('bad') }] },
  ])
    expect(snapshotContent(row(patch), { path }, untouched)).toBeUndefined();
  for (const args of [{ path: 'other' }, { path, maxBytes: size - 1 }, { path, offsetBytes: 1 }]) {
    expect(snapshotContent(r, args, untouched)).toBeUndefined();
  }
  for (const changes of [
    { recalled: true },
    { contentReference: 'old' },
    { resultRevisionHash: sha('after') },
    { authority: 'assistant' },
  ]) {
    expect(snapshotContent({ ...r, ...changes }, { path }, untouched)).toBeUndefined();
  }
  expect(untouched.size).toBe(0);
});
