import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { modelReadbacks, restoredReadbacks } from '../packages/kernel/src/coding-chat-readback.js';
import { projectReadbacks } from '../packages/kernel/src/coding-chat-project-read.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const source = '// ' + '范围🔎'.repeat(32) + '\r\n';
const file = 'src/range.mjs';
const rows = ['project.read', 'workspace.read'].map((name, i) => ({
  name,
  requestId: 'request-' + i,
  resultArtifactHash: hash('result-' + i),
  status: 'OK',
}));
function read(working: boolean, text = source, path = file) {
  return {
    status: 'OK',
    payload: { bytesRead: Buffer.byteLength(text), kind: 'read', offsetBytes: 0, path, text },
    sourceRefs: [{ artifactHash: hash(text) }],
    truncated: false,
    ...(working && { manifestHashAndRevisionHashFrom: 'workspaceAccess' }),
  };
}
const output = (i: number, raw: unknown) => ({
  type: 'function_call_output',
  call_id: 'c' + i,
  output: JSON.stringify(raw),
});
const call = (n: number) => ({
  type: 'function_call',
  call_id: 'c' + n,
  name: !n ? 'project_read' : 'workspace_read',
  arguments: JSON.stringify({ path: file, offsetBytes: 0, maxBytes: 8192 }),
});
const batch = (first: unknown = read(false), last: unknown = read(true)) => [
  call(0),
  output(0, first),
  call(1),
  output(1, last),
];
const reminder = {
  authority: 'guidance-only',
  repeatedReads: 0,
  changedFilesInLatestEdit: 1,
  matchingWholeFiles: 1,
  next: 'Read-back confirms contents only. Check this revision.',
};
const step = (change: object) => ({
  role: 'user',
  content: JSON.stringify({ codingCheckpoint: { ...reminder, ...change } }),
});

it('shares only the verified text while leaving both receipts bound to their own read', () => {
  const input = [...batch(), step({})];
  const original = structuredClone(input);
  const result = modelReadbacks({ input }, rows, true);
  expect(input).toEqual(original);
  expect([...result.refs]).toEqual([1]);
  expect(result.items.slice(0, 3)).toEqual(input.slice(0, 3));
  const { text, ...header } = read(true).payload;
  expect(text).toBe(source);
  expect(result.items[3]).toEqual(
    output(1, {
      ...read(true),
      payload: { ...header, textMatchesProjectRead: 'projectToolObservations[0].payload.text' },
    }),
  );
  expect(restoredReadbacks(result.items, rows).items).toEqual(input);
  expect(modelReadbacks({ input }, rows, false).items).toEqual(input);
  for (const token of [rows[1]!.requestId, rows[1]!.resultArtifactHash])
    expect(modelReadbacks({ input, instructions: token }, rows, true).items).toEqual(input);
});

it('leaves partial, changed, stale, ambiguous, or review-bearing evidence literal', () => {
  const tests: unknown[][] = [];
  for (const x of [
    read(true, 'short'),
    read(true, source.replace('\r\n', '\n')),
    read(true, source, 'other.mjs'),
    { ...read(true), truncated: true },
    { ...read(true), sourceRefs: [] },
    { ...read(true), manifestHashAndRevisionHashFrom: undefined },
    { ...read(true), headFrom: 0 },
    { ...read(true), manifestHashAndRevisionHashFrom: undefined, headFrom: 1 },
    { ...read(true), manifestHashAndRevisionHashFrom: undefined, headFrom: -1 },
    { ...read(true), manifestHashAndRevisionHashFrom: undefined, headFrom: '0' },
    { ...read(true), payload: { ...read(true).payload, extra: 'unknown' } },
    { ...read(true), payload: { ...read(true).payload, offsetBytes: 1 } },
  ])
    tests.push(batch(read(false), x));
  for (const x of [
    { ...read(false), truncated: true },
    { ...read(false), payload: { ...read(false).payload, bytesRead: 10 } },
    { ...read(false), sourceRefs: [{ artifactHash: hash('wrong') }] },
    read(false, 'small'),
  ])
    tests.push(batch(x));
  for (const diff of [
    { reviews: [] },
    { diagnostics: [] },
    { repeatedReads: 1 },
    { changedFilesInLatestEdit: 2 },
    { authority: 'unknown' },
    { next: 'new guidance' },
    { deletedFilesExcluded: 1 },
  ])
    tests.push([...batch(), step(diff)]);
  tests.push([...batch(), { role: 'user', content: '{' }]);
  for (const input of tests) {
    const result = projectReadbacks(input, rows, false);
    expect(result.refs.size).toBe(0);
    expect(result.items).toEqual(input);
  }
  const [a, b, c, d] = batch();
  for (const edit of [
    { updated: [file] },
    { changes: [] },
    { atomicEdit: true },
    { sameTransactionAs: 'x' },
    { status: 'FAILED' },
  ]) {
    const input = [a, b, output(2, { status: 'OK', ...edit }), c, d];
    const receipt = [rows[0]!, { name: 'workspace.edit', status: 'OK' }, rows[1]!];
    expect(projectReadbacks(input, receipt, false).refs.size).toBe(0);
  }
});
