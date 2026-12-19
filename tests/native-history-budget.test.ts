import { expect, it } from 'vitest';
import { fitNativeHistory } from '../packages/kernel/src/native-history-budget.js';

it('fits a suffix of paired exchanges once each and does not let the cut notice displace input', () => {
  const seen = new Set<number>();
  let probes = 0;
  const fit = fitNativeHistory(
    6,
    1006,
    400,
    (index) => {
      if (seen.has(index)) throw new Error('Duplicate projection');
      seen.add(index);
      return {
        user: 'X'.repeat(8),
        completion: { provider: 'openai', version: 1, calls: [], items: [] },
        results: [],
      };
    },
    (_start, exchanges, notes) => {
      probes++;
      return {
        prompt: 'USER' + exchanges.map((e) => e.user).join('') + (notes ? 'optional notes' : ''),
        maxOutputTokens: 100,
      };
    },
  );
  expect(fit.estimated).toBe(400);
  expect(fit.start).toBe(969);
  expect(fit.notes).toBe(false);
  expect(fit.request.prompt).toBe('USER' + 'X'.repeat(296));
  expect(probes).toBeLessThanOrEqual(14);
  expect(seen.size).toBe(1000);
});

it('never reintroduces exchanges at or before the cleared boundary to fill unused capacity', () => {
  const fit = fitNativeHistory(
    113,
    113,
    100,
    () => {
      throw new Error('Cleared turn');
    },
    (_, exchanges, notes) => ({
      prompt: JSON.stringify({ exchanges, notes }),
      maxOutputTokens: 10,
    }),
  );
  expect(fit.start).toBe(113);
  expect(fit.notes).toBe(false);
});
