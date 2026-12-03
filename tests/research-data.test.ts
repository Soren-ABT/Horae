import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkPairedMetrics,
  PAIRED_METRICS_TOLERANCE,
} from '../packages/verification/src/research-data.js';

afterEach(() => vi.restoreAllMocks());
const report = (reported = { n: 2, baselineMean: 3, candidateMean: 5, meanDifference: 2 }) => ({
  id: 'analysis',
  kind: 'paired-metrics-v1',
  dataSourceId: 'data',
  protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
  reported,
});
const data = (
  rows: unknown[] = [
    { id: 'a', baseline: 2, candidate: 3 },
    { id: 'b', baseline: 4, candidate: 7 },
  ],
) => JSON.stringify({ version: 1, kind: 'paired-observations', rows });

describe('independent frozen paired-metrics computation', () => {
  it('recomputes supplied observations without fixture gold and limits PASS to arithmetic consistency', () => {
    const result = checkPairedMetrics(data(), report());
    expect(result.status).toBe('PASS');
    expect(result.recomputed).toEqual({
      n: 2,
      baselineMean: 3,
      candidateMean: 5,
      meanDifference: 2,
    });
    expect(result.coverage).toBe('COMPUTATION_CONSISTENCY');
    expect(result.studyValidity).toBe('NOT_CHECKED');
    expect(result.reason).toContain('Data authenticity');
    expect(result.tolerance).toEqual(PAIRED_METRICS_TOLERANCE);
  });
  it('accepts a correctly reported negative difference without asserting benefit or scientific refutation', () => {
    const result = checkPairedMetrics(
      data([
        { id: 'negative-a', baseline: 8, candidate: 5 },
        { id: 'negative-b', baseline: 4, candidate: 3 },
      ]),
      report({ n: 2, baselineMean: 6, candidateMean: 4, meanDifference: -2 }),
    );
    expect(result.status).toBe('PASS');
    expect(result.recomputed?.meanDifference).toBe(-2);
    expect(result.studyValidity).toBe('NOT_CHECKED');
  });
  it.each(['n', 'baselineMean', 'candidateMean', 'meanDifference'] as const)(
    'rejects an incorrect reported %s',
    (field) => {
      const actual = report();
      actual.reported[field] += 1;
      const result = checkPairedMetrics(data(), actual);
      expect(result.status).toBe('FAIL');
      expect(result.recomputed).toEqual({
        n: 2,
        baselineMean: 3,
        candidateMean: 5,
        meanDifference: 2,
      });
      expect(result.reason).toContain('not scientific refutation');
    },
  );
  it('fails when a frozen observation changes while the submitted report stays the same', () => {
    expect(
      checkPairedMetrics(
        data([
          { id: 'a', baseline: 2, candidate: 30 },
          { id: 'b', baseline: 4, candidate: 7 },
        ]),
        report(),
      ).status,
    ).toBe('FAIL');
  });
  it('retains small terms under severe cancellation and computes paired differences directly', () => {
    const result = checkPairedMetrics(
      data([
        { id: 'large', baseline: 1e12, candidate: 1e12 },
        { id: 'small', baseline: 1e-5, candidate: 4e-5 },
        { id: 'cancel', baseline: -1e12, candidate: -1e12 },
      ]),
      report({ n: 3, baselineMean: 1e-5 / 3, candidateMean: 4e-5 / 3, meanDifference: 1e-5 }),
    );
    expect(result.status).toBe('PASS');
    expect(result.recomputed?.baselineMean).toBeCloseTo(1e-5 / 3, 12);
    expect(result.recomputed?.meanDifference).toBeCloseTo(1e-5, 12);
  });
  it('records a fixed tolerance and does not allow callers to widen it or provide gold', () => {
    expect(checkPairedMetrics(data(), { ...report(), tolerance: 1e9 }).status).toBe('INCONCLUSIVE');
    expect(checkPairedMetrics(data(), { ...report(), gold: report().reported }).status).toBe(
      'INCONCLUSIVE',
    );
    const close = report();
    close.reported.meanDifference += 5e-10;
    expect(checkPairedMetrics(data(), close).status).toBe('PASS');
    const outside = report();
    outside.reported.meanDifference += 2e-9;
    expect(checkPairedMetrics(data(), outside).status).toBe('FAIL');
    expect(
      checkPairedMetrics(
        data([{ id: 'a', baseline: 1e12, candidate: 1e12 }]),
        report({ n: 1, baselineMean: 1e12 + 0.5, candidateMean: 1e12, meanDifference: 0 }),
      ).status,
    ).toBe('FAIL');
  });
  it.each([
    data([]),
    data([{ id: 'a', baseline: 1 }]),
    data([{ id: 'a', baseline: null, candidate: 2 }]),
    data([{ id: 'a', baseline: 1, candidate: 2, gold: 2 }]),
    data([
      { id: 'a', baseline: 1, candidate: 2 },
      { id: 'a', baseline: 2, candidate: 3 },
    ]),
    data([{ id: '', baseline: 1, candidate: 2 }]),
    data([{ id: 'a', baseline: 1e12 + 1, candidate: 2 }]),
    '{"version":1,"kind":"paired-observations","rows":[{"id":"a","baseline":1e309,"candidate":2}]}',
    '{"version":1,"kind":"paired-observations","rows":[{"id":"a","baseline":NaN,"candidate":2}]}',
    '{"version":1,"kind":"paired-observations","rows":[{"id":"a","baseline":1,"baseline":2,"candidate":2}]}',
    '{"version":1,"kind":"paired-observations","rows":[{"id":"a","baseline":1,"b\\u0061seline":2,"candidate":2}]}',
    JSON.stringify({ version: 1, kind: 'paired-observations', rows: [], script: 'ignored()' }),
  ])(
    'classifies invalid or ambiguous data as INCONCLUSIVE rather than a negative scientific result',
    (text) => {
      expect(checkPairedMetrics(text, report()).status).toBe('INCONCLUSIVE');
    },
  );
  it('enforces byte/row boundaries and valid UTF-8 before interpreting a dataset', () => {
    expect(checkPairedMetrics(' '.repeat(65537), report()).status).toBe('INCONCLUSIVE');
    expect(
      checkPairedMetrics(
        data(
          Array.from({ length: 1025 }, (_, id) => ({ id: String(id), baseline: 1, candidate: 2 })),
        ),
        report(),
      ).status,
    ).toBe('INCONCLUSIVE');
    expect(checkPairedMetrics(new Uint8Array([0xc3, 0x28]), report()).status).toBe('INCONCLUSIVE');
    const rows = Array.from({ length: 1024 }, (_, id) => ({
      id: String(id),
      baseline: 0,
      candidate: 1,
    }));
    expect(
      checkPairedMetrics(
        data(rows),
        report({ n: 1024, baselineMean: 0, candidateMean: 1, meanDifference: 1 }),
      ).status,
    ).toBe('PASS');
  });
  it('does not reinterpret unexpected checker faults as missing data, FAIL, or scientific refutation', () => {
    vi.spyOn(JSON, 'parse').mockImplementation(() => {
      throw new Error('INJECTED_INTERNAL_FAILURE');
    });
    const result = checkPairedMetrics(data(), report());
    expect(result.status).toBe('HARNESS_ERROR');
    expect(result.reason).toContain('no scientific conclusion');
  });
});
