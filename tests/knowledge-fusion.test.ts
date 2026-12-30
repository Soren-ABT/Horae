import { describe, expect, it } from 'vitest';
import {
  fusePassages,
  identifierFor,
  lexicalVote,
} from '../packages/knowledge/src/hybrid-ranking.js';

function vote(blockId: string, score: number) {
  return { blockId, score };
}
function ranked(scores: Map<string, number>) {
  return [...scores].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}
describe('authorized passage fusion', () => {
  it('takes one vote per physical block in each lane, ties share a rank and non-positive scores supply no evidence', () => {
    const a = vote('a', 1),
      b = vote('b', 1),
      c = vote('c', 0.4);
    const empty = [vote('d', 0), vote('e', -1), vote('f', NaN), vote('g', Infinity)];
    const baseline = fusePassages([a, b, c], [a, b, c]);
    const aliased = fusePassages([a, a, b, c, ...empty], [a, b, b, c, c, ...empty]);
    expect(aliased).toEqual(baseline);
    expect(aliased.size).toBe(3);
    expect(aliased.get('a')).toBe(aliased.get('b'));
    expect(aliased.get('a')).toBeGreaterThan(aliased.get('c')!);
    expect(fusePassages([], empty).size).toBe(0);
  });
  it('respects strong leading margins despite a near tie in the other lane, independent of units', () => {
    const lexical = [vote('a', 9.2), vote('b', 0.2)];
    const semantic = [vote('b', 0.85), vote('a', 0.8499)];
    expect(ranked(fusePassages(lexical, semantic))).toEqual(['a', 'b']);
    expect(
      ranked(
        fusePassages(
          lexical.map((r) => vote(r.blockId, r.score * 100)),
          semantic,
        ),
      ),
    ).toEqual(['a', 'b']);
    expect(ranked(fusePassages(lexical, [vote('b', 0.9), vote('a', 0.1)]))).toEqual(['b', 'a']);
    expect(ranked(fusePassages(lexical, [vote('c', 0.01)]))[0]).toEqual('a');
  });
  it('preserves low-ranked evidence for reopening and handles flat score distributions without NaN', () => {
    const tied = Array.from({ length: 100 }, (_, i) => vote(String(i), 0.25));
    const flat = fusePassages([], tied);
    expect(flat.size).toEqual(100);
    expect(new Set(flat.values()).size).toBe(1);
    expect(flat.get('0')).toBeGreaterThan(0);
    const weighted = fusePassages(
      tied.map((r, i) => vote(r.blockId, 1 / (i + 1))),
      [],
    );
    expect(weighted.get('68')).toBeGreaterThan(weighted.get('99')!);
    expect(weighted.get('99')).toBeGreaterThan(0);
  });
  it('prioritizes whole technical identifiers over lookalikes, only for a standalone query', () => {
    for (const q of ['v1.2', 'ERR_Q-17', 'np-042-C', 'A24', 'XY-4.3']) {
      const identifier = identifierFor(q);
      expect(identifier).toBe(q.toLowerCase());
      const rows = ['X' + q, q + '.3', q + '-ab', q + '_2', 'See (' + q + ').'].map((text, i) =>
        lexicalVote({ blockId: String(i), text }, 9 - i, identifier),
      );
      expect(rows.filter((row) => row.exactIdentifier).map((r) => r.blockId)).toEqual(['4']);
      expect(ranked(fusePassages(rows, [vote('1', 1), vote('0', 0.6)]))[0]).toEqual('4');
    }
    expect(identifierFor('What changed in v1.2?')).toBeNull();
    expect(identifierFor('123')).toBeNull();
    expect(identifierFor('plain')).toBeNull();
  });
});
