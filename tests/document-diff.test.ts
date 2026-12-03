import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { diffLines, type DiffRow } from '../apps/desktop/src/renderer/document-diff.js';

function assertExact(before: string, after: string): DiffRow[] {
  const result = diffLines(before, after);
  expect(result.status).toBe('ready');
  if (result.status !== 'ready') throw new Error('Expected an exact line diff');
  expect(
    result.rows
      .filter((row) => row.kind !== 'add')
      .map((row) => row.text)
      .join(''),
  ).toBe(before);
  expect(
    result.rows
      .filter((row) => row.kind !== 'remove')
      .map((row) => row.text)
      .join(''),
  ).toBe(after);
  let oldLine = 1,
    newLine = 1;
  for (const row of result.rows) {
    expect(row.text.length).toBeGreaterThan(0);
    expect(row.oldLine).toBe(row.kind === 'add' ? null : oldLine++);
    expect(row.newLine).toBe(row.kind === 'remove' ? null : newLine++);
  }
  return result.rows;
}

describe('bounded exact document line differences', () => {
  it.each([
    ['', ''],
    ['', 'new\n'],
    ['old\n', ''],
    ['\n', '\n\n'],
    ['\n\n', '\n'],
    ['first\nlast', 'first\nlast\n'],
    ['first\nlast\n', 'first\nlast'],
    ['first\r\nlast\r\n', 'first\nlast\n'],
    ['a\rb\nc', 'a\rb\nd'],
    ['中😀\nα e\u0301\n', '中😀\nα é\n'],
    ['same\nsame\nend\n', 'same\nnew\nsame\nend\n'],
    ['before\nkeep\nafter\n', 'before\nkeep\nreplace\n'],
    ['a\nb\n', 'b\na\n'],
  ])('reconstructs both original byte sequences: %j → %j', (before, after) => {
    assertExact(before, after);
  });

  it('assigns exact old and new line numbers to context, removal and addition', () => {
    expect(assertExact('keep\nold\r\nend', 'keep\nnew\r\nend')).toEqual([
      { kind: 'context', text: 'keep\n', oldLine: 1, newLine: 1 },
      { kind: 'remove', text: 'old\r\n', oldLine: 2, newLine: null },
      { kind: 'add', text: 'new\r\n', oldLine: null, newLine: 2 },
      { kind: 'context', text: 'end', oldLine: 3, newLine: 3 },
    ]);
  });

  it('does not normalize line endings or silently remove an EOF newline change', () => {
    const rows = assertExact('same\r\nend\n', 'same\nend');
    expect(rows.filter((row) => row.kind === 'context')).toEqual([]);
    expect(rows.filter((row) => row.kind === 'remove').map((row) => row.text)).toEqual([
      'same\r\n',
      'end\n',
    ]);
    expect(rows.filter((row) => row.kind === 'add').map((row) => row.text)).toEqual([
      'same\n',
      'end',
    ]);
  });

  it('preserves arbitrary Unicode, repeated lines and mixed endings across 200 seeded pairs', () => {
    const text = fc
      .array(fc.constantFrom('a', 'b', '', '中', '😀', 'α', 'e\u0301', '\r', '\n', '\r\n'), {
        maxLength: 90,
      })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(text, text, (before, after) => {
        assertExact(before, after);
      }),
      { seed: 20261101, numRuns: 200 },
    );
  });

  it('accepts the inclusive UTF-8 byte cap but returns only limit for overlarge input', () => {
    assertExact('a'.repeat(262144), 'a'.repeat(262144));
    for (const [before, after] of [
      ['a'.repeat(262145), ''],
      ['', 'a'.repeat(262145)],
      ['中'.repeat(87382), ''],
      ['', '😀'.repeat(65537)],
    ])
      expect(diffLines(before!, after!)).toEqual({ status: 'limit' });
  });

  it('accepts 4000 lines and refuses 4001 even when they are identical', () => {
    assertExact('x\n'.repeat(4000), 'x\n'.repeat(4000));
    expect(diffLines('x\n'.repeat(4001), 'x\n'.repeat(4001))).toEqual({ status: 'limit' });
  });

  it('honors the exact matrix-cell boundary without publishing approximate rows', () => {
    const before = Array.from({ length: 999 }, (_, index) => `old-${index}\n`).join('');
    const after = Array.from({ length: 999 }, (_, index) => `new-${index}\n`).join('');
    const rows = assertExact(before, after);
    expect(rows).toHaveLength(1998);
    expect(diffLines(before + 'old-999\n', after + 'new-999\n')).toEqual({ status: 'limit' });
  });

  it('uses matching prefix and suffix without rejecting a small exact changed middle', () => {
    const prefix = 'shared prefix\n'.repeat(1500),
      suffix = 'shared suffix\n'.repeat(1500);
    const rows = assertExact(prefix + 'old\n' + suffix, prefix + 'new\n' + suffix);
    expect(rows.filter((row) => row.kind === 'add')).toHaveLength(1);
    expect(rows.filter((row) => row.kind === 'remove')).toHaveLength(1);
  });
});
