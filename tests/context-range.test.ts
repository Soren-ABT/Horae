import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { HoraeError } from '../packages/contracts/src/index.js';
import {
  readContextRange,
  readSourceRange,
  verifiedBytePage,
} from '../packages/kernel/src/context-range.js';

const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const reader = (bytes: Buffer) => ({
  readRange: vi.fn((_hash: string, offset: number, length: number) => {
    if (offset > bytes.length) throw new Error('INVALID_ARTIFACT_READ_OFFSET');
    return { bytes: bytes.subarray(offset, offset + length), size: bytes.length };
  }),
});
const block = (bytes: Buffer, start = 0, limit = bytes.length) => ({
  artifactHash: hash(bytes),
  blockId: 'slice',
  kind: 'message',
  label: 'slice',
  required: true,
  offsetBytes: start,
  lengthBytes: limit - start,
});
function result(f: () => unknown) {
  try {
    return f();
  } catch (e) {
    if (e instanceof HoraeError && e.code === 'CONTEXT_SOURCE_RANGE') return 'invalid';
    throw e;
  }
}

// Independent oracle: count whole code points, never scan continuation bits.
it.each(['', 'ASCII', 'aß中😀Z', '\uFEFFx\uFEFF', 'e\u0301🚀\r\n'])(
  'matches the full original for every byte boundary and every subgrant in %j',
  (text) => {
    const bytes = Buffer.from(text),
      store = reader(bytes);
    const ends = [0];
    for (const cp of text) ends.push(ends.at(-1)! + Buffer.byteLength(cp));
    let checked = 0;
    for (let start = 0; start <= bytes.length; start++) {
      for (let limit = start; limit <= bytes.length; limit++) {
        const grant = block(bytes, start, limit);
        for (let offset = 0; offset <= bytes.length + 1; offset++) {
          for (let length = 1; length <= bytes.length + 2; length++) {
            const end = ends.findLast((n) => n <= limit && n <= offset + length)!;
            const expected =
              offset < start ||
              offset > limit ||
              !ends.includes(offset) ||
              (end === offset && offset < limit)
                ? 'invalid'
                : {
                    content: bytes.subarray(offset, end).toString('utf8'),
                    offsetBytes: offset,
                    lengthBytes: end - offset,
                    nextOffsetBytes: end < limit ? end : null,
                    contentHash: hash(bytes.subarray(offset, end)),
                  };
            const actual = result(() => readContextRange(store, grant, offset, length));
            if (JSON.stringify(actual) !== JSON.stringify(expected))
              expect({ start, limit, offset, length, actual }).toEqual({
                start,
                limit,
                offset,
                length,
                actual: expected,
              });
            if (!start && limit === bytes.length) {
              expect(
                result(() => readSourceRange(store, grant.artifactHash, offset, length)),
              ).toEqual(expected);
              expect(result(() => verifiedBytePage(bytes, offset, length))).toEqual(expected);
            }
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  },
);
it('never promotes an invalid or shortened grant to full source access', () => {
  const bytes = Buffer.from('abcdefgh'),
    store = reader(bytes);
  for (const [offset, length] of [
    [-1, 1],
    [0, 0],
    [1.1, 4],
    [0, Infinity],
    [NaN, 5],
    [9, 1],
    [0, Number.MAX_SAFE_INTEGER + 1],
  ] as const)
    expect(result(() => readSourceRange(store, 'source', offset, length))).toBe('invalid');
  for (const [start, end] of [
    [1, 3],
    [0, 12],
    [-1, 5],
    [0, -1],
    [0, NaN],
    [0, 2.5],
  ] as const)
    expect(result(() => readContextRange(store, block(bytes, start, end), 0, 4))).toBe('invalid');
  const page = readContextRange(store, block(bytes, 2, 5), 3, Number.MAX_SAFE_INTEGER);
  expect(page).toMatchObject({ content: 'de', lengthBytes: 2, nextOffsetBytes: null });
  expect(store.readRange).toHaveBeenLastCalledWith(hash(bytes), 3, 3);
});
it('still verifies out-of-page bytes and rejects invalid UTF-8 in the page', () => {
  const env = branchFixture();
  try {
    const bytes = Buffer.from('abcd' + 'x'.repeat(128 * 1024));
    const h = env.artifacts.put(bytes).hash;
    const read = () => readSourceRange(env.artifacts, h, 0, 4);
    expect(read().content).toBe('abcd');
    bytes[bytes.length - 1] = 1;
    writeFileSync(env.artifacts.pathFor(h), bytes);
    expect(read).toThrow('ARTIFACT_CORRUPT');
    const invalid = env.artifacts.put(Buffer.from([0xc0, 0xc1, 0x20])).hash;
    expect(() => readSourceRange(env.artifacts, invalid, 0, 3)).toThrow();
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it.each([
  ['short page', 8, 2],
  ['missing UTF-8 lookahead', 8, 3],
  ['extra retained bytes', 8, 5],
  ['unknown physical size', NaN, 4],
  ['fractional size', 5.5, 4],
  ['impossible size', Number.MAX_SAFE_INTEGER, 4],
] as const)('rejects inconsistent retained windows (%s)', (_, size, retained) => {
  const bytes = Buffer.from('abcdefgh');
  const source = { readRange: () => ({ bytes: bytes.subarray(0, retained), size }) };
  expect(result(() => readSourceRange(source, hash(bytes), 0, 3))).toBe('invalid');
  expect(result(() => readContextRange(source, block(bytes, 0, 3), 0, 3))).toBe('invalid');
});
