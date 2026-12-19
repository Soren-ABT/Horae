import { describe, expect, it } from 'vitest';
import type { WorkspaceEdit } from '../packages/contracts/src/workspace.js';
import { reusedPrefix, writeFits } from '../packages/kernel/src/workspace-write-budget.js';
import { editedContent } from '../packages/workspaces/src/edit-content.js';

const MiB = 1024 * 1024;

describe('workspace write admission', () => {
  it('charges physical bytes including pending and proposed writes up to exactly 512 MiB', () => {
    const budget = {
      writtenBytesUsed: 510 * MiB,
      writtenBytesReserved: MiB,
      reusedPrefixBytes: 500 * MiB,
    };
    expect(writeFits(budget)).toBe(true);
    expect(writeFits(budget, MiB + 1)).toBe(false);
    expect(writeFits({ ...budget, writtenBytesReserved: MiB + 1 })).toBe(false);
  });

  it('limits new content to exactly 32 MiB even with ample physical capacity', () => {
    const budget = {
      writtenBytesUsed: 100 * MiB,
      writtenBytesReserved: MiB,
      reusedPrefixBytes: 70 * MiB,
    };
    expect(writeFits(budget)).toBe(true);
    expect(writeFits({ ...budget, writtenBytesUsed: 100 * MiB + 1 })).toBe(false);
    expect(writeFits({ ...budget, reusedPrefixBytes: 70 * MiB - 1 })).toBe(false);
  });

  it('preserves all used bytes and unsettled reservations on legacy ledgers', () => {
    const legacy = Object.freeze({ writtenBytesUsed: 30 * MiB, writtenBytesReserved: MiB });
    expect(writeFits(legacy)).toBe(true);
    expect(writeFits({ ...legacy, writtenBytesUsed: 30 * MiB + 1 })).toBe(false);
    expect(writeFits({ ...legacy, writtenBytesReserved: MiB + 1 })).toBe(false);
    expect(writeFits({ ...legacy, writtenBytesUsed: 32 * MiB }, 0)).toBe(false);
  });

  it.each([-1, 0.5, NaN, Infinity, MiB + 1])(
    'never borrows against reserved bytes or invalid prefix credit %s',
    (reusedPrefixBytes) => {
      expect(
        writeFits({ writtenBytesUsed: MiB, writtenBytesReserved: MiB, reusedPrefixBytes }),
      ).toBe(false);
    },
  );
});

describe('workspace append receipt credit', () => {
  const expectedHash = 'a'.repeat(64);
  const append = { op: 'append', path: 'notes.md', expectedHash, content: '中文😀' } as const;
  const create = {
    op: 'create',
    path: 'new.txt',
    expectedHash: null,
    content: '\uFEFF词\r\n',
  } as const;
  const suffixBytes = Buffer.byteLength(append.content);

  it.each([
    ['a\r\n', 'b\n', 'a\r\nb\r\n'],
    ['a\n', 'b\r\n', 'a\nb\n'],
    ['a\r\nb\r', '\nc\n', 'a\r\nb\r\nc\r\n'],
    ['\uFEFF正文\n', '\uFEFF尾行😀\r\n', '\uFEFF正文\n尾行😀\n'],
  ])('credits just the scanned bytes of %j after normalizing %j', (before, content, after) => {
    const edit = { ...append, content };
    const original = Buffer.from(before);
    const result = editedContent(edit, original);
    if (!result.matched || !result.bytes) throw Error('expected append');
    expect(result.bytes.toString()).toBe(after);
    expect(reusedPrefix([edit], result.bytes.length, original.length)).toBe(original.length);
  });

  it('credits multiple append prefixes but charges creates verbatim, including BOM and CRLF', () => {
    const edits = [append, create, { ...append, path: 'second.md', content: '\uFEFFx\r\ny\n' }];
    const scanned = 29;
    const minimum = scanned + suffixBytes + Buffer.byteLength(create.content + 'x\ny\n');
    expect(reusedPrefix(edits, minimum - 1, scanned)).toBe(0);
    expect(reusedPrefix(edits, minimum, scanned)).toBe(scanned);
    expect(reusedPrefix(edits, minimum + 2, scanned)).toBe(scanned);
    expect(reusedPrefix(edits, minimum + 3, scanned)).toBe(0);
    expect(reusedPrefix([create], scanned + Buffer.byteLength(create.content), scanned)).toBe(0);
  });

  it('rejects batches that also replace, rewrite or delete an existing file', () => {
    const other = { path: 'other.md', expectedHash };
    const edits: WorkspaceEdit[] = [
      { ...other, op: 'write', content: 'new' },
      { ...other, op: 'replace', oldText: 'old', newText: 'new' },
      { ...other, op: 'delete' },
    ];
    for (const edit of edits) {
      expect(reusedPrefix([append, edit], 36 + suffixBytes, 36)).toBe(0);
    }
  });

  it('gives no credit for missing, inconsistent or over-limit receipt totals', () => {
    for (const [written, scanned] of [
      [0, 36],
      [36 + suffixBytes, 0],
      [0, 0],
      [36 + suffixBytes - 1, 36],
      [36 + suffixBytes + 1, 36],
      [MiB + suffixBytes, MiB],
      [36 + suffixBytes, Infinity],
      [36.5 + suffixBytes, 36.5],
      [NaN, 36],
    ] as const) {
      expect(reusedPrefix([append], written, scanned)).toBe(0);
    }
  });
});
