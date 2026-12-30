import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  assessStability,
  assertDrained,
  requiresRssExtension,
} from '../tools/lifecycle-stability-metrics.mjs';

// The four inputs used by the metrics are portable. Verify their provenance
// against the frozen protocol in the full historical run.
const protocol = JSON.parse(readFileSync('tests/fixtures/lifecycle-stability.json', 'utf8'));
it.skipIf(process.env.HORAE_TEST_INPUTS === 'checkout')(
  'matches the registered resource thresholds',
  () => {
    const original = JSON.parse(
      readFileSync(
        'research/lifecycle-architecture-audit-20261110/p08-resource-prereg.json',
        'utf8',
      ),
    );
    expect(original).toMatchObject(protocol);
  },
);
function samples(heapSlope = 0) {
  return Array.from({ length: protocol.warmupCycles + protocol.measurementCycles }, (_, i) => ({
    closed: { heapUsed: 20_000_000 + i * heapSlope, rss: 200_000_000, handleCount: 50 },
    workerDrained: { memory: { heapUsed: 30_000_000 } },
  }));
}
describe('preregistered fixed-data resource assessment', () => {
  it('keeps the original exit failed when only RSS is eligible for diagnostic extension', () => {
    const report = assessStability(samples(), protocol);
    expect(requiresRssExtension(report)).toBe(false);
    report.metrics.processRss.passed = false;
    expect(requiresRssExtension(report)).toBe(true);
    expect(report.metrics.processRss.passed).toBe(false);
    report.metrics.mainPostGcHeap.passed = false;
    expect(requiresRssExtension(report)).toBe(false);
  });
  it('rejects sustained retained heap growth even when individual cycles drain', () => {
    const report = assessStability(samples(500_000), protocol);
    expect(report.passed).toBe(false);
    expect(report.metrics.mainPostGcHeap.slopePerCycle).toBe(500_000);
  });
  it('accepts stable warm high water and rejects missing native telemetry', () => {
    expect(assessStability(samples(), protocol).passed).toBe(true);
    const unavailable = samples().map((s) => ({
      ...s,
      closed: { ...s.closed, handleCount: null },
    }));
    expect(assessStability(unavailable, protocol).passed).toBe(false);
  });
  it('does not allow lifecycle residue or an incomplete measurement denominator', () => {
    expect(() => assertDrained({ 'client.pending': 1 })).toThrow(/client.pending/);
    expect(() => assessStability(samples().slice(1), protocol)).toThrow();
  });
});
