import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { projectListDigests } from '../packages/kernel/src/coding-chat-project-digests.js';
import { modelReadbacks, restoredReadbacks } from '../packages/kernel/src/coding-chat-readback.js';
import type { Row } from '../packages/kernel/src/coding-chat-packets.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const text = '// 复核🔎\r\nexport const n = 41;\n';
const path = 'src/b.ts',
  size = Buffer.byteLength(text);
const file = { path, artifactHash: sha(text), size };
const initial = { snapshotId: 'frozen', manifestHash: sha('manifest') };
const scope = { inputVersion: 1, contractVersion: 2, authorizationVersion: 3 };
const grant = {
  ...initial,
  authorizationVersion: 3,
  state: 'ACTIVE',
  allowedTools: ['project.list', 'project.read'],
};
const head = { mode: 'coding', ...scope, rootAuthority: {}, projectSnapshotAccess: grant };
type Item = {
  role?: string;
  content?: string;
  type?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
};
function fixture(entries = [{ ...file, path: 'src/a.ts' }, file]) {
  const packet = {
    ...initial,
    status: 'OK',
    truncated: false,
    nextOffsetBytes: null,
    nextCursor: null,
  };
  const ls = {
    ...packet,
    scannedBytes: 0,
    payload: { kind: 'list', entries },
    sourceRefs: entries.map(({ path, artifactHash }) => ({ path, artifactHash })),
  };
  const read = {
    ...packet,
    scannedBytes: size,
    payload: { kind: 'read', path, text, bytesRead: size, offsetBytes: 0 },
    sourceRefs: [{ path, artifactHash: file.artifactHash, offsetBytes: 0, lengthBytes: size }],
  };
  const rows: Row[] = [ls, read].map((r, i) => {
    const content = JSON.stringify(r);
    return {
      ...initial,
      ...scope,
      requestId: 'q' + i,
      currentVersion: true,
      authority: 'untrusted-source-evidence',
      recalled: false,
      name: i ? 'project.read' : 'project.list',
      status: 'OK',
      content,
      resultArtifactHash: sha(content),
      receiptArtifactHash: sha('receipt' + i),
    };
  });
  const input: Item[] = [
    { role: 'user', content: JSON.stringify(head) },
    { type: 'function_call', call_id: 'ls', name: 'project_list', arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'ls',
      output: JSON.stringify({ status: 'OK', payload: ls.payload, truncated: false }),
    },
    {
      type: 'function_call',
      call_id: 'read',
      name: 'project_read',
      arguments: JSON.stringify({ path }),
    },
    {
      type: 'function_call_output',
      call_id: 'read',
      output: JSON.stringify({
        status: 'OK',
        payload: read.payload,
        sourceRefs: [{ artifactHash: file.artifactHash }],
        truncated: false,
      }),
    },
  ];
  return { input, rows };
}

it('keeps complete UTF-8 payloads and immutable path identity even when two files have the same digest', () => {
  const { input, rows } = fixture();
  const preserved = structuredClone(input);
  const wire = modelReadbacks({ input }, rows, true);
  expect(input).toEqual(preserved);
  expect(wire.refs.size).toBe(0);
  const view = wire.items as Item[];
  expect(view.slice(0, 4)).toEqual(input.slice(0, 4));
  const older = JSON.parse(input[4]!.output!);
  expect(JSON.parse(view[4]!.output!)).toEqual({
    status: 'OK',
    payload: older.payload,
    truncated: false,
    artifactHashFrom: 1,
  });
  const prior = structuredClone(view);
  prior[4]!.output = view[4]!.output!.replace(
    '"artifactHashFrom":1',
    '"artifactHashFrom":{"projectList":0,"entry":1}',
  );
  expect(restoredReadbacks(prior, rows).items).toEqual(input);
  expect(view[4]!.output!.length).toBeLessThan(input[4]!.output!.length);
  expect(restoredReadbacks(view, rows).items).toEqual(input);
  expect(restoredReadbacks(input, rows).items).toEqual(input);
  expect(modelReadbacks({ input }, rows, false).items).toEqual(input);
});

it('keeps explicit hashes on ambiguous, incomplete, unsorted or single-file listings', () => {
  const a = { ...file, path: 'src/a.ts' };
  for (const entries of [
    [file],
    [file, a],
    [a, a, file],
    [a, { ...file, path: 'src/B.ts' }, file],
    [a, { ...file, size: size + 1 }],
    [a, { ...file, artifactHash: sha('other') }],
    [a, { ...file, path: 'src/c.ts' }],
  ]) {
    const { input, rows } = fixture(entries);
    expect(projectListDigests(input, rows, false)).toEqual(input);
  }
});

it('requires visible matching calls, authorization, immutable receipts and exact bytes before sharing or restoring', () => {
  const mutations: Array<(input: Item[], rows: Row[]) => void> = [
    (v) => {
      v[0]!.content = JSON.stringify({ ...head, scopeId: 'delegate' });
    },
    (v) => {
      v[0]!.content = JSON.stringify({
        ...head,
        projectSnapshotAccess: { ...grant, state: 'REVOKED' },
      });
    },
    (v) => {
      v[1]!.arguments = '{"pathPrefix":"src"}';
    },
    (v) => {
      v[2]!.output += ' ';
    },
    (v) => {
      v[3]!.name = 'workspace_read';
    },
    (v) => {
      v[3]!.arguments = JSON.stringify({ path, offsetBytes: 1 });
    },
    (v) => {
      v[3]!.arguments = '{"path":"src/a.ts","path":"src/b.ts"}';
    },
    (v) => {
      v[3]!.call_id = 'ls';
      v[4]!.call_id = 'ls';
    },
    (v) => {
      v[4]!.call_id = 'other';
    },
    (v) => {
      v[4]!.output = v[4]!.output!.replace('41', '42');
    },
  ];
  for (const change of [
    { snapshotId: 'another' },
    { receiptArtifactHash: 'missing' },
    { resultArtifactHash: sha('unknown') },
    { currentVersion: false },
    { authorizationVersion: 4 },
    { inputVersion: 0 },
    { contractVersion: 0 },
    { requestId: 'q0' },
    { recalled: true },
    { contentReference: {} },
  ])
    mutations.push((_, rows) => {
      rows[1] = { ...rows[1], ...change };
    });
  for (const mutate of mutations)
    for (const restore of [true, false]) {
      const { input, rows } = fixture();
      const items = restore ? (projectListDigests(input, rows, false) as Item[]) : input;
      mutate(items, rows);
      const frozen = structuredClone(items);
      expect(projectListDigests(items, rows, restore)).toEqual(frozen);
    }
});
it('does not follow indices or reconstruct a reference with duplicate, missing or extra fields', () => {
  const { input, rows } = fixture();
  const items = projectListDigests(input, rows, false) as Item[];
  const result = items[4]!.output!;
  for (const value of [
    '0',
    '1.0',
    '-1',
    '"1"',
    '1,"artifactHashFrom":1',
    '1,"extra":1',
    'null',
    '{"projectList":1,"entry":1}',
    '{"projectList":0,"entry":1,"entry":1}',
    '{"projectList":0,"entry":0}',
    '{"projectList":0,"entry":1,"extra":1}',
  ]) {
    items[4]!.output = result.replace('"artifactHashFrom":1', '"artifactHashFrom":' + value);
    expect(items[4]!.output).not.toBe(result);
    expect(restoredReadbacks(items, rows).items).toEqual(items);
  }
});
