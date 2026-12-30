import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  hash,
  original,
  packet,
  path,
  receipt,
  reply,
  replyBatch,
  runScripted,
  write,
  type Wire,
} from './helpers/coding-chat-fixture.js';

const api = 'api.mjs',
  bridge = 'format.mjs',
  parser = 'range.mjs';
const seed = {
  [api]: "export * from './format.mjs';\n",
  [bridge]: "export * from './range.mjs';\n",
  [parser]: 'export {};\r\n',
};
const range = [
  'export function parseRange(text) {',
  "  if (typeof text !== 'string' || !/^[0-9]+:[0-9]+$/.test(text))",
  "    throw new TypeError('非法区间');",
  "  const [lo, hi] = text.split(':').map(BigInt);",
  "  if (hi <= lo) throw new RangeError('区间端点逆序');",
  '  return [lo, hi];',
  '}',
  '',
].join('\r\n');
const client = [
  "import { parseWindow as parse } from './api.mjs';",
  'export function answer(rows) {',
  '  const sorted = rows.map(parse).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);',
  '  let count = 0n, next = 0n;',
  '  for (const [lo, hi] of sorted) {',
  '    if (hi < next) continue;',
  '    count += hi - (lo > next ? lo : next) + 1n;',
  '    next = hi + 1n;',
  '  }',
  '  return count;',
  '}',
  '',
].join('\n');
const fixed = {
  ...seed,
  [parser]: range.replace('hi <= lo', 'hi < lo'),
  [path]: client.replace('parseWindow', 'parseRange'),
};
const read = (file: string) =>
  ['workspace_read', { path: file, offsetBytes: 0, maxBytes: 8192 }] as const;
const check = (wire: Wire) => JSON.parse(wire.messages.at(-1)!.content).codingCheckpoint;

function steps(history: Wire[], combined: boolean) {
  const step = history.length,
    shift = Number(combined),
    i = step + (step > 3 ? shift : 0),
    wire = history.at(-1)!;
  if (i === 1) return reply(step, 'workspace_list', { cursor: 0, limit: 10 });
  if (i === 2) {
    expect(receipt(wire).payload.entries[0]).toMatchObject({ path, artifactHash: hash(original) });
    return reply(step, 'workspace_edit', {
      expectedRevisionHash: packet(wire).workspaceAccess.revisionHash,
      edits: Object.entries(seed).map(([file, content]) => ({
        op: 'create',
        path: file,
        expectedHash: null,
        content,
      })),
    });
  }
  if (i === 3)
    return reply(step, 'workspace_edit', {
      expectedRevisionHash: '@1',
      edits: [
        { op: 'write', path: parser, expectedHash: '@1', content: range },
        ...(combined ? [{ op: 'write', path, expectedHash: hash(original), content: client }] : []),
      ],
    });
  if (i === 4) return reply(step, 'workspace_edit', write('@2', hash(original), client));
  if (i === 5) return replyBatch(step, [read(path), read(parser)]);
  if (i === 6) return replyBatch(step, [read(api), read(path)]);
  if (i === 7) return replyBatch(step, [read(bridge)]);
  if (i === 8) {
    expect(check(wire)).toMatchObject({
      authority: 'guidance-only',
      reviews: [{ kind: 'missing-export', caller: 4 - shift, i: 6 - shift, line: 1, column: 10 }],
    });
    return reply(step, 'workspace_edit', {
      expectedRevisionHash: '@' + (3 - shift),
      edits: [
        {
          op: 'replace',
          path,
          expectedHash: '@' + (3 - shift),
          oldText: 'parseWindow',
          newText: 'parseRange',
        },
        {
          op: 'replace',
          path: parser,
          expectedHash: '@2',
          oldText: 'hi <= lo',
          newText: 'hi < lo',
        },
      ],
    });
  }
  if (i === 9) return replyBatch(step, Object.keys(fixed).map(read));
  return reply(step);
}

// Import only these four fixed sources after checking the exact bytes on disk.
function verify(work: string) {
  for (const [file, text] of Object.entries(fixed))
    expect(readFileSync(join(work, file))).toEqual(Buffer.from(text));
  const probe = spawnSync(
    process.execPath,
    ['--permission', '--allow-fs-read=' + work, '--input-type=module', '-'],
    {
      cwd: work,
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
      env: {},
      input: [
        "import assert from 'node:assert/strict';",
        "import { answer } from './answer.mjs';",
        'const intervals = [];',
        'for (let a = 0; a < 4; a++) for (let b = a; b < 4; b++) intervals.push([a,b]);',
        'for (let mask = 0; mask < 1024; mask++) {',
        '  const rows = [], expected = new Set();',
        '  for (const [i, [a, b]] of intervals.entries()) if (mask & (1 << i)) {',
        "    rows.unshift(a + ':' + b);",
        '    for (let x = a; x <= b; x++) expected.add(x);',
        '  }',
        '  assert.equal(answer([...rows, ...rows]), BigInt(expected.size));',
        '}',
        "assert.equal(answer(['1:9007199254740993','9007199254740993:9007199254740994']), 9007199254740994n);",
        "assert.throws(() => answer(['3:2']), RangeError);",
        "for (const bad of ['1:', '0:-1', '1.2:9', '1:2:3', null]) assert.throws(() => answer(['1:2', bad]), TypeError);",
        "console.log('verified');",
      ].join('\n'),
    },
  );
  expect(probe.error).toBeUndefined();
  expect(probe.status, probe.stderr).toBe(0);
  expect(probe.stdout.trim()).toBe('verified');
}

it('recovers the visible digest for the right path after a reversed batch and still binds workspace reads independently', async () => {
  const source = '// ' + '检查🔎'.repeat(40) + '\n' + original;
  const dependency = 'values.mjs',
    content = 'export const value = 42;\n';
  const next = "import {value} from './values.mjs';\nexport const answer = value;\n";
  const { result, wires, saved } = await runScripted(
    (history) => {
      const i = history.length,
        wire = history.at(-1)!;
      if (i === 1) return reply(i, 'project_list', { cursor: 0, limit: 100 });
      if (i === 2)
        return replyBatch(
          i,
          [dependency, path].map(
            (file) => ['project_read', { path: file, offsetBytes: 0, maxBytes: 8192 }] as const,
          ),
        );
      if (i === 3 || i === 5) return replyBatch(i, [read(path)]);
      if (i === 4) {
        const receiptHash = receipt(wire).sourceRefs[0].artifactHash;
        return reply(
          i,
          'workspace_edit',
          write(packet(wire).workspaceAccess.revisionHash, receiptHash, next),
        );
      }
      return reply(i);
    },
    'Update answer.mjs using the named export from values.mjs. Check the saved file.',
    10,
    undefined,
    source,
    { [dependency]: content },
  );
  expect(result.run.reason).toBe('DELIVERED');
  expect(saved).toBe(next);
  expect(wires).toHaveLength(6);
  const [list, second, first] = wires[2]!.messages
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content));
  for (const [result, entry, file, text] of [
    [second, 1, dependency, content],
    [first, 0, path, source],
  ] as const) {
    expect(result.artifactHashFrom).toBe(entry);
    expect(list.payload.entries[entry]).toMatchObject({
      path: file,
      artifactHash: hash(text),
      size: Buffer.byteLength(text),
    });
    expect(result.payload).toMatchObject({ path: file, text, bytesRead: Buffer.byteLength(text) });
    expect(result).not.toHaveProperty('sourceRefs');
  }
  expect(receipt(wires[3]!)).toMatchObject({
    payload: { path, textMatchesProjectRead: 'projectToolObservations[2].payload.text' },
    sourceRefs: [{ artifactHash: hash(source) }],
  });
  expect(receipt(wires[4]!)).toMatchObject({ status: 'OK', nextRevisionHash: '@4' });
  expect(receipt(wires[5]!)).toMatchObject({
    payload: { path, text: next },
    sourceRefs: [{ artifactHash: hash(next) }],
  });
  for (let k = 1; k < wires.length; k++) {
    const previous = wires[k - 1]!.messages;
    expect(wires[k]!.messages.slice(0, previous.length)).toEqual(previous);
  }
});

it.each([false, true])(
  'resolves two star exports and repairs both reversed readbacks (combined write %s)',
  async (combined) => {
    const shift = Number(combined);
    const firstRead = 4 - shift;
    const { wires, result } = await runScripted(
      (history) => steps(history, combined),
      'Implement answer.mjs to count distinct integers in unsigned inclusive lo:hi ranges using BigInt. Reject malformed ranges and reversed endpoints. Create range.mjs and re-export its parser through format.mjs and api.mjs. Check all four files.',
      18,
      verify,
    );
    expect(result.run.reason).toBe('DELIVERED');
    expect(wires).toHaveLength(10 - shift);
    expect(result.toolRequests.map((r) => r.resultStatus)).toEqual(Array(14 - shift).fill('OK'));
    for (const [i, next] of wires.slice(1).entries()) {
      const before = wires[i]!;
      expect(next.tools).toEqual(before.tools);
      expect(next.messages.slice(0, before.messages.length)).toEqual(before.messages);
    }
    const outputs = wires[5 - shift]!.messages.filter((m) => m.role === 'tool').map((m) =>
      JSON.parse(m.content),
    );
    for (const [pin, index, file, text, slot] of [
      [3 - shift, firstRead, path, client, shift],
      [2, firstRead + 1, parser, range, 0],
    ] as const) {
      expect(outputs[pin]).toEqual({
        status: 'OK',
        nextRevisionHash: '@' + pin,
        updated: combined ? [path, parser] : [file],
      });
      expect(outputs[index].sourceRefs).toEqual([{ artifactHash: hash(text) }]);
      expect(outputs[index].payload).toEqual({
        kind: 'read',
        path: file,
        offsetBytes: 0,
        bytesRead: Buffer.byteLength(text),
        textMatchesWrite: '@' + pin + ' workspace_edit.edits[' + slot + '].content',
      });
    }
    expect(outputs[firstRead + 1].headFrom).toBe(firstRead);
    expect(outputs[firstRead + 1]).not.toHaveProperty('manifestHashAndRevisionHashFrom');
    expect(outputs[firstRead].manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(outputs[firstRead].revisionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt(wires[6 - shift]!)).toEqual({
      status: 'OK',
      sameAs: 'projectToolObservations[' + firstRead + ']',
      ...(!combined && { textMatchesWrite: '@3 workspace_edit.edits[0].content' }),
    });
    // The first star is still unresolved until the second barrel has been read.
    for (const i of [5, 6]) {
      expect(check(wires[i - shift]!)).toMatchObject({
        matchingWholeFiles: 1 + shift,
        changedFilesInLatestEdit: 1 + shift,
      });
      expect(check(wires[i - shift]!)).not.toHaveProperty('reviews');
    }
    expect(outputs[firstRead].revisionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.toolRequests[9 - shift]!.call.arguments).toMatchObject({
      expectedRevisionHash: outputs[firstRead].revisionHash,
      edits: [
        { path, expectedHash: hash(client) },
        { path: parser, expectedHash: hash(range) },
      ],
    });
    expect(receipt(wires[8 - shift]!)).toMatchObject({
      nextRevisionHash: '@' + (9 - shift),
      updated: [path, parser],
    });
    const fresh = wires[9 - shift]!.messages.slice(wires[8 - shift]!.messages.length);
    expect(
      fresh.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content).payload),
    ).toMatchObject(Object.entries(fixed).map(([file, text]) => ({ path: file, text })));
    expect(check(wires[9 - shift]!)).toMatchObject({
      matchingWholeFiles: 2,
      changedFilesInLatestEdit: 2,
    });
    expect(JSON.stringify(fresh)).not.toMatch(/missing-export|textMatchesWrite|parseWindow/);
  },
  45000,
);
