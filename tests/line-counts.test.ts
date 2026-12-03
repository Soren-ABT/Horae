import { describe, expect, it } from 'vitest';
import { LINE_COUNT_LIMITS, countLineChanges } from '../packages/workspaces/src/line-counts.js';

/**
 * The change card shows `+N −M`; a wrong number is worse than no number, so the
 * helper must be exact or explicitly not exact.
 */

describe('line change counts', () => {
  it('counts an unchanged file as zero', () => {
    expect(countLineChanges('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0, exact: true });
  });

  it('counts a pure addition and a pure deletion', () => {
    expect(countLineChanges('a\n', 'a\nb\nc\n')).toEqual({ added: 2, removed: 0, exact: true });
    expect(countLineChanges('a\nb\nc\n', 'a\n')).toEqual({ added: 0, removed: 2, exact: true });
  });

  it('counts a replacement as one of each, not as a whole-file rewrite', () => {
    expect(countLineChanges('a\nb\nc\n', 'a\nB\nc\n')).toEqual({
      added: 1,
      removed: 1,
      exact: true,
    });
  });

  it('handles an empty side', () => {
    expect(countLineChanges('', 'x\ny\n')).toEqual({ added: 2, removed: 0, exact: true });
    expect(countLineChanges('x\ny\n', '')).toEqual({ added: 0, removed: 2, exact: true });
    expect(countLineChanges('', '')).toEqual({ added: 0, removed: 0, exact: true });
  });

  it('treats a missing trailing newline as a distinct change', () => {
    // The line really did change; pretending otherwise would hide a diff.
    expect(countLineChanges('a\nb', 'a\nb\n')).toEqual({ added: 1, removed: 1, exact: true });
  });

  it('reports not-exact instead of guessing above the byte budget', () => {
    const huge = 'x'.repeat(LINE_COUNT_LIMITS.bytes + 1);
    expect(countLineChanges('a\n', huge)).toEqual({ added: 0, removed: 0, exact: false });
    expect(countLineChanges(huge, 'a\n')).toEqual({ added: 0, removed: 0, exact: false });
  });

  it('reports not-exact above the line budget', () => {
    const many = 'line\n'.repeat(LINE_COUNT_LIMITS.lines + 1);
    expect(countLineChanges(many, 'a\n').exact).toBe(false);
  });

  it('reports not-exact when the LCS table would be too large', () => {
    const a = Array.from({ length: 1_200 }, (_, index) => `a${index}\n`).join(''),
      b = Array.from({ length: 1_200 }, (_, index) => `b${index}\n`).join('');
    expect(countLineChanges(a, b).exact).toBe(false);
  });

  it('never returns a negative count', () => {
    const samples: [string, string][] = [
      ['a\nb\nc\n', 'c\nb\na\n'],
      ['\n\n\n', '\n'],
      ['x', ''],
    ];
    for (const [before, after] of samples) {
      const result = countLineChanges(before, after);
      expect(result.added).toBeGreaterThanOrEqual(0);
      expect(result.removed).toBeGreaterThanOrEqual(0);
    }
  });

  it('agrees with a brute-force LCS on small inputs', () => {
    const lineSets = ['a\n', 'b\n', 'a\nb\n', 'b\na\n', 'a\nb\nc\n', 'c\na\n', ''];
    const lcs = (x: string[], y: string[]): number => {
      const table = Array.from({ length: x.length + 1 }, () =>
        new Array<number>(y.length + 1).fill(0),
      );
      for (let i = 1; i <= x.length; i++)
        for (let j = 1; j <= y.length; j++)
          table[i]![j] =
            x[i - 1] === y[j - 1]
              ? table[i - 1]![j - 1]! + 1
              : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
      return table[x.length]![y.length]!;
    };
    const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const before of lineSets)
      for (const after of lineSets) {
        const common = lcs(lines(before), lines(after));
        const result = countLineChanges(before, after);
        expect(result).toEqual({
          added: lines(after).length - common,
          removed: lines(before).length - common,
          exact: true,
        });
      }
  });
});
