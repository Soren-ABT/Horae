import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'vitest';
import { modelReadbacks, writeReadbacks } from '../packages/kernel/src/coding-chat-readback.js';

const a = 'export const alpha = "用户";\r\n'.repeat(14);
const b = 'const expected = "@6 workspace_edit.edits[0].content";\n'.repeat(12);
const arg = (i: number) => '@' + i + ' workspace_edit.edits[0].content';
const call = (id: string, name: string, args: object) => ({
  type: 'function_call',
  call_id: id,
  name,
  arguments: JSON.stringify(args),
});
const response = (id: string, data: object) => ({
  type: 'function_call_output',
  call_id: id,
  output: JSON.stringify(data),
});
const write = (n: number, path: string, content: string) => [
  call('w' + n, 'workspace_edit', {
    expectedRevisionHash: '@' + (n - 1),
    edits: [{ op: 'write', path, content, expectedHash: 'd'.repeat(64) }],
  }),
  response('w' + n, { status: 'OK', nextRevisionHash: '@' + n, updated: [path] }),
];
const read = (id: string, path: string, text: string) =>
  response(id, {
    status: 'OK',
    truncated: false,
    sourceRefs: [{ artifactHash: createHash('sha256').update(text).digest('hex') }],
    payload: { bytesRead: Buffer.byteLength(text), kind: 'read', offsetBytes: 0, path, text },
  });
const checkpoint = (fields: object = {}) => ({
  role: 'user',
  content: JSON.stringify({ codingCheckpoint: { authority: 'guidance-only', ...fields } }),
});
type Item = Record<string, string>;
function batch(): Item[] {
  return [
    ...write(5, 'a.ts', a),
    ...write(6, 'b.ts', b),
    call('rb', 'workspace_read', { path: 'b.ts' }),
    call('ra', 'workspace_read', { path: 'a.ts' }),
    read('rb', 'b.ts', b),
    read('ra', 'a.ts', a),
    checkpoint(),
  ];
}
it('keeps old sessions and publicly citable batches literal', () => {
  const input = batch();
  const rows = Array.from({ length: 9 }, (_, i) => ({
    name: 'workspace.read',
    requestId: 'read-request-' + i,
    resultArtifactHash: createHash('sha256')
      .update('result-' + i)
      .digest('hex'),
  }));
  assert.deepEqual([...modelReadbacks({ input }, rows, true).refs], [7, 8]);
  assert.deepEqual(modelReadbacks({ input }, rows, false).items, input);
  assert.deepEqual(modelReadbacks({ input }, rows.slice(0, 8), true).items, input);
  for (const row of rows.slice(7)) {
    for (const citation of [row.requestId, row.resultArtifactHash]) {
      for (const body of [
        { input, instructions: 'Refer to ' + citation },
        { input, tools: [{ description: citation }] },
        { input: [...input, { role: 'user', content: JSON.stringify({ citation }) }] },
      ]) {
        const issued = modelReadbacks(body, rows, true);
        assert.equal(issued.refs.size, 0);
        assert.deepEqual(issued.items, body.input);
      }
    }
  }
  assert.equal(
    modelReadbacks({ input, instructions: rows[2]!.requestId }, rows, true).refs.size,
    2,
  );
});

it('proves a full read from exactly the preceding visible writes, in either file order', () => {
  const input = batch(),
    original = structuredClone(input);
  const { items, refs } = writeReadbacks(input, false);
  assert.deepEqual(input, original);
  assert.deepEqual([...refs], [7, 8]);
  assert.deepEqual(items.slice(0, 6), input.slice(0, 6));
  for (const [n, pin] of [
    [6, 6],
    [7, 5],
  ] as const) {
    const raw = JSON.parse(input[n]!.output!);
    delete raw.payload.text;
    raw.payload.textMatchesWrite = arg(pin);
    assert.deepEqual(items[n], { ...input[n], output: JSON.stringify(raw) });
  }
  assert.deepEqual(writeReadbacks(items, true).items, input);
  assert.deepEqual(writeReadbacks(input, true).items, input);
});
it('does not touch a partial, stale, ambiguous, focused or review-bearing batch', () => {
  for (const alter of [
    (m: Item[]) => m.splice(4, 1),
    (m: Item[]) => {
      m.splice(4, 1);
      m.splice(5, 1);
    },
    (m: Item[]) => {
      m[5]!.name = 'project_read';
    },
    (m: Item[]) => {
      m[4]!.arguments = '{"path":"a.ts","path":"b.ts"}';
    },
    (m: Item[]) => {
      m[4]!.arguments = '{"path":"b.ts","offsetBytes":1}';
    },
    (m: Item[]) => {
      m[4]!.arguments = '{"path":"b.ts","maxBytes":4}';
    },
    (m: Item[]) => {
      m[0]!.arguments = m[0]!.arguments!.replace('"write"', '"create"');
    },
    (m: Item[]) => {
      m[2]!.arguments = m[2]!.arguments!.replace('b.ts', 'a.ts');
    },
    (m: Item[]) => {
      m[3]!.output = m[3]!.output!.replace('@6', '@8');
    },
    (m: Item[]) => {
      m[3]!.output = m[3]!.output!.replace('OK', 'CONFLICT');
    },
    (m: Item[]) => {
      m[6]!.call_id = 'ra';
    },
    (m: Item[]) => {
      m[7] = read('ra', 'a.ts', a.replaceAll('\r\n', '\n'));
    },
    (m: Item[]) => {
      m[6]!.output = m[6]!.output!.replace('false', 'true');
    },
    (m: Item[]) => {
      m[6]!.output = m[6]!.output!.replace(/"[0-9a-f]{64}"/, '"changed"');
    },
    (m: Item[]) => {
      m[8] = checkpoint({ reviews: [] });
    },
    (m: Item[]) => {
      m[8] = checkpoint({ diagnostics: [] });
    },
    (m: Item[]) => m.splice(4, 0, checkpoint()),
    (m: Item[]) => m.pop(),
  ]) {
    const input = batch();
    alter(input);
    const result = writeReadbacks(input, false);
    assert.deepEqual(result.items, input);
    assert.equal(result.refs.size, 0);
  }
});
it('retains exact prior bytes and direct access to literal text on later repeats and refusals', () => {
  const input = batch();
  const issued = writeReadbacks(input, false);
  for (const status of [
    { status: 'OK', sameAs: 'projectToolObservations[7]' },
    { status: 'FAILED', reason: 'READ_ALREADY_VISIBLE', reuse: 7 },
  ]) {
    const longer = [
      ...input,
      call('repeat', 'workspace_read', { path: 'b.ts' }),
      response('repeat', status),
    ];
    const sent = writeReadbacks(longer, false);
    assert.deepEqual(sent.items.slice(0, input.length), issued.items);
    assert.deepEqual(
      sent.items.at(-1),
      response('repeat', { ...status, textMatchesWrite: arg(6) }),
    );
    assert.deepEqual(writeReadbacks(sent.items, true).items, longer);
    for (const i of [6, sent.items.length - 1]) {
      const wrong = structuredClone(sent.items) as Item[];
      wrong[i]!.output = wrong[i]!.output!.replace('@6', '@5');
      assert.equal(writeReadbacks(wrong, true).refs.size, 0);
    }
  }
});

const matched = {
  format: 'workspace-progress-v1',
  changedFilesInLatestEdit: 2,
  matchingWholeFiles: 2,
  repeatedReads: 0,
};
function singleBatch(): Item[] {
  return [
    call('w6', 'workspace_edit', {
      expectedRevisionHash: '@5',
      edits: [
        { op: 'write', path: 'b.ts', expectedHash: 'b'.repeat(64), content: b },
        { op: 'write', path: 'a.ts', expectedHash: 'a'.repeat(64), content: a },
      ],
    }),
    response('w6', { status: 'OK', nextRevisionHash: '@6', updated: ['a.ts', 'b.ts'] }),
    call('ra', 'workspace_read', { path: 'a.ts' }),
    call('rb', 'workspace_read', { path: 'b.ts' }),
    read('ra', 'a.ts', a),
    read('rb', 'b.ts', b),
    checkpoint(matched),
  ];
}
it('locates each file in the original edits array independently of sorted receipt order', () => {
  const input = singleBatch();
  const { items, refs } = writeReadbacks(input, false);
  assert.deepEqual([...refs], [7, 8]);
  assert.deepEqual(writeReadbacks(items, true).items, input);
  assert.deepEqual(writeReadbacks(input, true).items, input);
  for (const [n, index] of [
    [4, 1],
    [5, 0],
  ] as const) {
    const raw = JSON.parse(input[n]!.output!);
    delete raw.payload.text;
    raw.payload.textMatchesWrite = '@6 workspace_edit.edits[' + index + '].content';
    assert.deepEqual(items[n], { ...input[n], output: JSON.stringify(raw) });
  }
  for (const status of [
    { status: 'OK', sameAs: 'projectToolObservations[7]' },
    { status: 'FAILED', reason: 'READ_ALREADY_VISIBLE', reuse: 7 },
  ] as const) {
    const longer = [
      ...input,
      call('next', 'workspace_read', { path: 'a.ts' }),
      response('next', status),
    ];
    const sent = writeReadbacks(longer, false);
    assert.deepEqual(sent.items.slice(0, input.length), items);
    assert.deepEqual(sent.items.at(-1), response('next', status));
    assert.deepEqual(writeReadbacks(sent.items, true).items, longer);
    const corrupt = structuredClone(sent.items) as Item[];
    corrupt[4]!.output = corrupt[4]!.output!.replace('edits[1]', 'edits[0]');
    assert.equal(writeReadbacks(corrupt, true).refs.size, 0);
    for (const slot of [1, 0]) {
      const legacy = [
        ...sent.items.slice(0, -1),
        response('next', {
          ...status,
          textMatchesWrite: '@6 workspace_edit.edits[' + slot + '].content',
        }),
      ];
      const restored = writeReadbacks(legacy, true);
      if (status.status === 'FAILED' && slot === 1) assert.deepEqual(restored.items, longer);
      else assert.equal(restored.refs.size, 0);
    }
  }
});
it('leaves multi-file reads literal for mixed edits, no-ops, focus, reviews and incomplete evidence', () => {
  for (const alter of [
    (m: Item[]) => {
      m[0]!.arguments = m[0]!.arguments!.replace('"write"', '"append"');
    },
    (m: Item[]) => {
      m[1]!.output = m[1]!.output!.replace(',"b.ts"', '');
    },
    (m: Item[]) => {
      m[1]!.output = m[1]!.output!.replace('}', ',"atomicEdit":"bound"}');
    },
    (m: Item[]) => {
      m.splice(5, 1);
      m.splice(3, 1);
    },
    (m: Item[]) => {
      m[4] = read('ra', 'a.ts', a.replaceAll('\r\n', '\n'));
    },
    (m: Item[]) => {
      m[6] = checkpoint({ ...matched, reviews: [] });
    },
    (m: Item[]) => {
      m[6] = checkpoint({ ...matched, diagnostics: [] });
    },
    (m: Item[]) => {
      m[6] = checkpoint({ ...matched, repeatedReads: 1 });
    },
    (m: Item[]) => {
      m[6] = checkpoint({ ...matched, matchingWholeFiles: 1 });
    },
    (m: Item[]) => {
      m[6] = checkpoint({ ...matched, changedFilesInLatestEdit: 3 });
    },
    (m: Item[]) => {
      m[6] = checkpoint();
    },
  ]) {
    const input = singleBatch();
    alter(input);
    const result = writeReadbacks(input, false);
    assert.deepEqual(result.items, input);
    assert.equal(result.refs.size, 0);
  }
});

it('keeps the historical single-write group following an unrelated multi-file edit', () => {
  const leading = singleBatch().slice(0, 2);
  const call = leading[0]!,
    receipt = leading[1]!;
  call.call_id = receipt.call_id = 'w4';
  call.arguments = call
    .arguments!.replace('@5', '@3')
    .replaceAll('a.ts', 'c.ts')
    .replaceAll('b.ts', 'd.ts');
  receipt.output = receipt
    .output!.replace('@6', '@4')
    .replaceAll('a.ts', 'c.ts')
    .replaceAll('b.ts', 'd.ts');
  const original = [...leading, ...batch()];
  const issued = [...leading, ...writeReadbacks(batch(), false).items];
  assert.deepEqual([...writeReadbacks(issued, true).refs], [7, 8]);
  assert.deepEqual(writeReadbacks(issued, true).items, original);
  assert.deepEqual(writeReadbacks(original, false).items, issued);
});
