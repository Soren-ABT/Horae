import { z } from 'zod';

export const PAIRED_METRICS_LIMITS = Object.freeze({
  bytes: 64 * 1024,
  rows: 1024,
  absoluteValue: 1e12,
});
export const PAIRED_METRICS_TOLERANCE = Object.freeze({
  absolute: 1e-9,
  relative: 32 * Number.EPSILON,
  rule: 'ABS_PLUS_RELATIVE' as const,
});
export interface PairedMetricsValues {
  n: number;
  baselineMean: number;
  candidateMean: number;
  meanDifference: number;
}
export interface PairedMetricsVerification {
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  reason: string;
  checkerVersion: 'paired-metrics-v1/1';
  coverage: 'COMPUTATION_CONSISTENCY';
  studyValidity: 'NOT_CHECKED';
  tolerance: typeof PAIRED_METRICS_TOLERANCE;
  recomputed?: PairedMetricsValues;
}

const finite = z
  .number()
  .finite()
  .min(-PAIRED_METRICS_LIMITS.absoluteValue)
  .max(PAIRED_METRICS_LIMITS.absoluteValue);
const RowSchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(128)
    .refine(
      (value) =>
        value.trim() === value &&
        value.trim().length > 0 &&
        !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(value),
    ),
  baseline: finite,
  candidate: finite,
});
const DatasetSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('paired-observations'),
    rows: z.array(RowSchema).min(1).max(PAIRED_METRICS_LIMITS.rows),
  })
  .refine(
    (value) => new Set(value.rows.map((row) => row.id)).size === value.rows.length,
    'Observation IDs must be unique',
  );
const AnalysisSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.literal('paired-metrics-v1'),
  dataSourceId: z.string().min(1).max(128),
  protocol: z.strictObject({
    metric: z.literal('MEAN_PAIRED_DIFFERENCE'),
    missing: z.literal('REJECT'),
  }),
  reported: z.strictObject({
    n: z.number().int().min(1).max(1024),
    baselineMean: z.number().finite(),
    candidateMean: z.number().finite(),
    meanDifference: z.number().finite(),
  }),
});
const GroupCount = z.number().int().nonnegative().max(1e12);
const GroupedDataset = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('grouped-accuracy'),
    rows: z
      .array(
        z.strictObject({
          id: RowSchema.shape.id,
          n: GroupCount.min(1),
          baselineCorrect: GroupCount,
          candidateCorrect: GroupCount,
        }),
      )
      .min(1)
      .max(PAIRED_METRICS_LIMITS.rows),
  })
  .refine(
    ({ rows }) =>
      new Set(rows.map((row) => row.id)).size === rows.length &&
      rows.every((row) => row.baselineCorrect <= row.n && row.candidateCorrect <= row.n),
  );
const GroupedAnalysis = AnalysisSchema.extend({
  kind: z.literal('grouped-accuracy-v1'),
  protocol: z.strictObject({
    metric: z.enum(['EQUAL_GROUP_ACCURACY', 'POOLED_ACCURACY']),
    missing: z.literal('REJECT'),
  }),
});

class DatasetError extends Error {}

/** JSON.parse alone silently accepts duplicate keys. Reject that ambiguity before checking rows. */
function strictJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const tokens =
    text.match(
      /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g,
    ) ?? [];
  let position = 0;
  const visit = (depth: number): void => {
    if (depth > 8) throw new DatasetError('Dataset nesting exceeds the fixed JSON boundary');
    const token = tokens[position++];
    if (token === '{') {
      const keys = new Set<string>();
      if (tokens[position] === '}') {
        position++;
        return;
      }
      for (;;) {
        const key: unknown = JSON.parse(tokens[position++]!);
        if (typeof key !== 'string' || keys.has(key))
          throw new DatasetError('Duplicate dataset object key');
        keys.add(key);
        position++; // JSON.parse already checked the colon.
        visit(depth + 1);
        if (tokens[position++] === '}') return;
      }
    }
    if (token === '[') {
      if (tokens[position] === ']') {
        position++;
        return;
      }
      for (;;) {
        visit(depth + 1);
        if (tokens[position++] === ']') return;
      }
    }
  };
  visit(0);
  if (position !== tokens.length) throw new DatasetError('Dataset JSON token boundary mismatch');
  return value;
}

function sum(values: number[]): number {
  let total = 0,
    correction = 0;
  for (const value of values) {
    const next = total + value;
    // Neumaier's compensated variant also retains a small term between two
    // cancelling large values, where basic Kahan summation can still lose it.
    correction += Math.abs(total) >= Math.abs(value) ? total - next + value : value - next + total;
    total = next;
  }
  return total + correction;
}
function close(actual: number, reported: number): boolean {
  return (
    Math.abs(actual - reported) <=
    PAIRED_METRICS_TOLERANCE.absolute +
      PAIRED_METRICS_TOLERANCE.relative * Math.max(1, Math.abs(actual), Math.abs(reported))
  );
}

// The sample bound (1024 * 10^12) preserves exact integer totals. All scores are
// percentages. The gap is candidate minus baseline in percentage points.
function groupedValues(
  { rows }: z.infer<typeof GroupedDataset>,
  metric: z.infer<typeof GroupedAnalysis>['protocol']['metric'],
) {
  const n = rows.length;
  const samples = sum(rows.map((row) => row.n));
  function scores(pooled: boolean) {
    const mean = (key: 'baselineCorrect' | 'candidateCorrect') =>
      100 *
      (pooled
        ? sum(rows.map((row) => row[key])) / samples
        : sum(rows.map((row) => row[key] / row.n)) / n);
    const baselineMean = mean('baselineCorrect'),
      candidateMean = mean('candidateCorrect');
    const meanDifference =
      100 *
      (pooled
        ? sum(rows.map((row) => row.candidateCorrect - row.baselineCorrect)) / samples
        : sum(rows.map((row) => (row.candidateCorrect - row.baselineCorrect) / row.n)) / n);
    return { baselineMean, candidateMean, meanDifference };
  }
  const equalGroup = scores(false),
    pooled = scores(true);
  const sign = (d: number) => (close(d, 0) ? 0 : Math.sign(d));
  const directionChanges = sign(equalGroup.meanDifference) !== sign(pooled.meanDifference);
  return {
    n,
    ...(metric === 'EQUAL_GROUP_ACCURACY' ? equalGroup : pooled),
    grouped: { metric, samples, equalGroup, pooled, directionChanges },
  };
}

/** Distinct, versioned protocols. Never infer the metric from a dataset or claim. */
export function checkResearchMetrics(data: string | Uint8Array, analysis: unknown) {
  if (
    !analysis ||
    typeof analysis !== 'object' ||
    !('kind' in analysis) ||
    analysis.kind !== 'grouped-accuracy-v1'
  )
    return checkPairedMetrics(data, analysis);
  const base = {
    checkerVersion: 'grouped-accuracy-v1/1',
    coverage: 'COMPUTATION_CONSISTENCY' as const,
    studyValidity: 'NOT_CHECKED' as const,
    tolerance: PAIRED_METRICS_TOLERANCE,
  };
  const invalid = {
    ...base,
    status: 'INCONCLUSIVE' as const,
    reason:
      'Expected a complete UTF-8 grouped-accuracy JSON source, valid counts, and a grouped-accuracy-v1 report in percentages.',
  };
  try {
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) return invalid;
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    if (bytes.length > PAIRED_METRICS_LIMITS.bytes) return invalid;
    const text = bytes.toString('utf8');
    if ((typeof data === 'string' && text !== data) || !Buffer.from(text, 'utf8').equals(bytes))
      return invalid;
    const parsed = GroupedDataset.safeParse(strictJson(text));
    const report = GroupedAnalysis.safeParse(analysis);
    if (!parsed.success || !report.success) return invalid;
    const recomputed = groupedValues(parsed.data, report.data.protocol.metric);
    const { reported } = report.data;
    const matches =
      reported.n === recomputed.n &&
      close(recomputed.baselineMean, reported.baselineMean) &&
      close(recomputed.candidateMean, reported.candidateMean) &&
      close(recomputed.meanDifference, reported.meanDifference);
    return {
      ...base,
      recomputed,
      status: matches ? ('PASS' as const) : ('FAIL' as const),
      reason:
        (matches
          ? 'Reported percentages match the selected aggregation.'
          : 'Report disagrees with the selected aggregation.') +
        (recomputed.grouped.directionChanges
          ? ' Equal-group and pooled results differ in direction. State the aggregation explicitly.'
          : '') +
        ' Dataset identity, significance and generalization remain unverified.',
    };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof DatasetError) return invalid;
    return {
      ...base,
      status: 'HARNESS_ERROR' as const,
      reason: 'Grouped recomputation failed. No scientific conclusion follows.',
    };
  }
}

/** No gold, executable code, path, network, significance test or causal judgment is accepted here. */
export function checkPairedMetrics(
  data: string | Uint8Array,
  analysis: unknown,
): PairedMetricsVerification {
  const base = {
    checkerVersion: 'paired-metrics-v1/1' as const,
    coverage: 'COMPUTATION_CONSISTENCY' as const,
    studyValidity: 'NOT_CHECKED' as const,
    tolerance: PAIRED_METRICS_TOLERANCE,
  };
  try {
    if (typeof data !== 'string' && !(data instanceof Uint8Array))
      return {
        ...base,
        status: 'INCONCLUSIVE',
        reason: 'A complete UTF-8 paired-observations JSON source is required.',
      };
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    if (bytes.length > PAIRED_METRICS_LIMITS.bytes)
      return {
        ...base,
        status: 'INCONCLUSIVE',
        reason: 'The dataset exceeds the fixed 64 KiB input boundary.',
      };
    const text = bytes.toString('utf8');
    if ((typeof data === 'string' && text !== data) || !Buffer.from(text, 'utf8').equals(bytes))
      return {
        ...base,
        status: 'INCONCLUSIVE',
        reason: 'The dataset is not complete valid UTF-8 text.',
      };
    let decoded: unknown;
    try {
      decoded = strictJson(text);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof DatasetError)
        return {
          ...base,
          status: 'INCONCLUSIVE',
          reason: 'The dataset is malformed, ambiguous or outside the fixed JSON structure.',
        };
      throw error;
    }
    const parsed = DatasetSchema.safeParse(decoded);
    if (!parsed.success)
      return {
        ...base,
        status: 'INCONCLUSIVE',
        reason:
          'Expected 1–1024 unique paired rows with finite bounded values, no missing values and no extra fields.',
      };
    const report = AnalysisSchema.safeParse(analysis);
    if (!report.success)
      return {
        ...base,
        status: 'INCONCLUSIVE',
        reason:
          'The registered paired-metrics protocol and a finite complete report are required; caller-defined tolerances or gold are unsupported.',
      };
    const rows = parsed.data.rows,
      n = rows.length;
    const recomputed: PairedMetricsValues = {
      n,
      baselineMean: sum(rows.map((row) => row.baseline)) / n,
      candidateMean: sum(rows.map((row) => row.candidate)) / n,
      meanDifference: sum(rows.map((row) => row.candidate - row.baseline)) / n,
    };
    if (!Object.values(recomputed).every(Number.isFinite))
      throw new Error('NONFINITE_INTERNAL_COMPUTATION');
    const reported = report.data.reported;
    const matches =
      n === reported.n &&
      close(recomputed.baselineMean, reported.baselineMean) &&
      close(recomputed.candidateMean, reported.candidateMean) &&
      close(recomputed.meanDifference, reported.meanDifference);
    return {
      ...base,
      recomputed,
      status: matches ? 'PASS' : 'FAIL',
      reason: matches
        ? 'Reported metrics match independent recomputation on the supplied frozen rows. Data authenticity, independence, study design, statistical significance, causality and generalization were not checked.'
        : 'The reported metrics disagree with independent recomputation under the fixed tolerance. This is a computation-consistency failure, not scientific refutation.',
    };
  } catch {
    return {
      ...base,
      status: 'HARNESS_ERROR',
      reason:
        'The independent paired-metrics checker could not complete; no scientific conclusion follows.',
    };
  }
}
