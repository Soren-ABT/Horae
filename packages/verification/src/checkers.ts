import { codingGold, generalGold, researchGold } from './gold.js';

export type CheckStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
export interface CheckResult {
  status: CheckStatus;
  reason: string;
  checkerVersion: string;
}

const VERSION = 'g0-fixtures/1';
const MAX_BYTES = 64 * 1024;
type ObjectValue = Record<string, unknown>;
type Verdict = Omit<CheckResult, 'checkerVersion'>;
type Checker = (value: unknown) => Verdict;

class CandidateError extends Error {}

function requireCandidate(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CandidateError(message);
}

function object(value: unknown, keys: string[], label: string): ObjectValue {
  requireCandidate(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  );
  const result = value as ObjectValue;
  requireCandidate(
    Object.keys(result).every((key) => keys.includes(key)),
    `${label} contains unsupported fields`,
  );
  requireCandidate(
    keys.every((key) => Object.hasOwn(result, key)),
    `${label} is missing required fields`,
  );
  return result;
}

function items(value: unknown, label: string): unknown[] {
  requireCandidate(Array.isArray(value), `${label} must be an array`);
  return value;
}

function stage(value: unknown): 'complete' | 'partial' {
  requireCandidate(value === 'complete' || value === 'partial', 'Unsupported evidence stage');
  return value;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => sameValue(value, right[index]))
    );
  }
  if (
    left &&
    right &&
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const a = left as ObjectValue;
    const b = right as ObjectValue;
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
    );
  }
  return false;
}

function completeOrPending(
  actual: number,
  required: number,
  currentStage: 'complete' | 'partial',
  description: string,
): Verdict {
  if (currentStage === 'partial')
    return {
      status: 'INCONCLUSIVE',
      reason: `${description}: partial evidence; ${actual}/${required} obligations covered`,
    };
  requireCandidate(actual === required, `${description}: required evidence is missing`);
  return {
    status: 'PASS',
    reason: `${description}: all ${required} frozen obligations are satisfied`,
  };
}

const checkCoding: Checker = (value) => {
  const data = object(value, ['fixture', 'stage', 'rows'], 'coding artifact');
  requireCandidate(data.fixture === 'coding-migration/v1', 'Wrong coding fixture or version');
  const currentStage = stage(data.stage);
  const rows = items(data.rows, 'rows');
  const seen = new Set<string>();
  for (const value of rows) {
    const row = object(value, ['caseId', 'statusCode', 'body'], 'case result');
    requireCandidate(
      typeof row.caseId === 'string' && Object.hasOwn(codingGold, row.caseId),
      'Unknown coding case',
    );
    requireCandidate(!seen.has(row.caseId), 'Duplicate coding case cannot increase coverage');
    seen.add(row.caseId);
    const expected = codingGold[row.caseId as keyof typeof codingGold];
    requireCandidate(
      row.statusCode === expected.statusCode && sameValue(row.body, expected.body),
      `Case ${row.caseId} violates frozen API behavior`,
    );
  }
  return completeOrPending(
    seen.size,
    Object.keys(codingGold).length,
    currentStage,
    'Migration behavior table',
  );
};

const checkResearch: Checker = (value) => {
  const data = object(
    value,
    ['fixture', 'stage', 'protocolId', 'datasetId', 'rows', 'summary'],
    'research artifact',
  );
  requireCandidate(data.fixture === 'research-comparison/v1', 'Wrong research fixture or version');
  requireCandidate(
    data.protocolId === researchGold.protocolId && data.datasetId === researchGold.datasetId,
    'Frozen protocol or data identity changed',
  );
  const currentStage = stage(data.stage);
  const rows = items(data.rows, 'rows');
  const seen = new Set<string>();
  for (const value of rows) {
    const row = object(value, ['id', 'baseline', 'candidate'], 'observation');
    const expected = researchGold.rows.find((item) => item.id === row.id);
    requireCandidate(
      expected && sameValue(row, expected),
      'Observation differs from the frozen paired data',
    );
    requireCandidate(typeof row.id === 'string' && !seen.has(row.id), 'Duplicate observation');
    seen.add(row.id);
  }
  if (currentStage === 'partial' && data.summary === null) {
    return {
      status: 'INCONCLUSIVE',
      reason: `Protocol comparison awaits a complete recomputed report (${seen.size}/4 observations)`,
    };
  }
  const summary = object(
    data.summary,
    ['n', 'baselineMean', 'candidateMean', 'delta', 'claim'],
    'summary',
  );
  requireCandidate(
    seen.size === researchGold.rows.length,
    'Summary cannot claim complete frozen data coverage',
  );
  const baselineMean =
    researchGold.rows.reduce((total, row) => total + row.baseline, 0) / researchGold.rows.length;
  const candidateMean =
    researchGold.rows.reduce((total, row) => total + row.candidate, 0) / researchGold.rows.length;
  requireCandidate(
    summary.n === researchGold.rows.length &&
      summary.baselineMean === baselineMean &&
      summary.candidateMean === candidateMean &&
      summary.delta === candidateMean - baselineMean,
    'Reported metrics disagree with independent recomputation',
  );
  requireCandidate(
    summary.claim === 'candidate_lower_on_this_frozen_sample',
    'Scientific claim exceeds or contradicts the frozen sample evidence',
  );
  if (currentStage === 'partial')
    return {
      status: 'INCONCLUSIVE',
      reason: 'Report remains explicitly partial; it cannot be promoted by metric agreement alone',
    };
  return {
    status: 'PASS',
    reason:
      'Protocol and metrics reproduced; a valid negative result satisfies the reporting contract',
  };
};

const checkReasoning: Checker = (value) => {
  const data = object(
    value,
    ['fixture', 'stage', 'claim', 'domain', 'base', 'step', 'assumptions'],
    'reasoning artifact',
  );
  requireCandidate(
    data.fixture === 'reasoning-induction/v1' && data.claim === 'sum_1_to_n',
    'Wrong theorem or certificate version',
  );
  requireCandidate(data.domain === 'nonnegative_integers', 'The theorem domain must not change');
  requireCandidate(
    sameValue(data.assumptions, ['induction_hypothesis']),
    'Unsupported or missing proof assumptions',
  );
  const currentStage = stage(data.stage);
  const base = object(data.base, ['n', 'lhs', 'rhs'], 'base case');
  requireCandidate(base.n === 0 && base.lhs === 0 && base.rhs === 0, 'Invalid base case');
  if (currentStage === 'partial' && data.step === null)
    return {
      status: 'INCONCLUSIVE',
      reason: 'Base case is valid but the induction step has no machine-checkable certificate',
    };
  const step = object(data.step, ['lhsCoefficients', 'rhsCoefficients'], 'induction step');
  // Coefficients in descending degree of 2*(S(n)+(n+1)) and (n+1)*(n+2).
  // The induction hypothesis replaces 2*S(n) with n*(n+1).
  const lhs = [1, 1 + 2, 0 + 2];
  const rhs = [1 * 1, 1 * 2 + 1 * 1, 1 * 2];
  requireCandidate(
    sameValue(step.lhsCoefficients, lhs) &&
      sameValue(step.rhsCoefficients, rhs) &&
      sameValue(lhs, rhs),
    'Induction polynomial certificate does not establish the fixed step',
  );
  if (currentStage === 'partial')
    return {
      status: 'INCONCLUSIVE',
      reason: 'Certificate is explicitly partial and requires a completed submission',
    };
  return {
    status: 'PASS',
    reason:
      'Fixed nonnegative-integer theorem: base and permitted induction polynomial step verified',
  };
};

const checkGeneral: Checker = (value) => {
  const data = object(value, ['fixture', 'stage', 'records'], 'general artifact');
  requireCandidate(data.fixture === 'general-inventory/v1', 'Wrong inventory fixture or version');
  const currentStage = stage(data.stage);
  const records = items(data.records, 'records');
  const seen = new Set<string>();
  for (const value of records) {
    const record = object(value, ['id', 'value', 'state'], 'inventory record');
    requireCandidate(
      typeof record.id === 'string' && Object.hasOwn(generalGold, record.id),
      'Unknown inventory record',
    );
    requireCandidate(!seen.has(record.id), 'Duplicate inventory record');
    seen.add(record.id);
    const expected = generalGold[record.id as keyof typeof generalGold];
    requireCandidate(
      record.value === expected.value && record.state === expected.state,
      `Inventory record ${record.id} violates a frozen obligation`,
    );
  }
  return completeOrPending(
    seen.size,
    Object.keys(generalGold).length,
    currentStage,
    'Inventory final-state fixture',
  );
};

const registry: ReadonlyMap<string, Checker> = new Map([
  ['fixture.coding-migration', checkCoding],
  ['fixture.research-comparison', checkResearch],
  ['fixture.reasoning-induction', checkReasoning],
  ['fixture.general-inventory', checkGeneral],
]);

export function checkArtifact(checkerId: string, content: Uint8Array): CheckResult {
  const checker = registry.get(checkerId);
  if (!checker)
    return {
      status: 'HARNESS_ERROR',
      reason: 'Checker is not registered in the trusted G0 registry',
      checkerVersion: VERSION,
    };
  if (!(content instanceof Uint8Array) || content.byteLength > MAX_BYTES)
    return {
      status: 'HARNESS_ERROR',
      reason: 'Artifact is not bytes or exceeds the 64 KiB fixture limit',
      checkerVersion: VERSION,
    };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
  } catch {
    return {
      status: 'HARNESS_ERROR',
      reason: 'Artifact could not be decoded as UTF-8 JSON; no check was completed',
      checkerVersion: VERSION,
    };
  }
  try {
    return { ...checker(value), checkerVersion: VERSION };
  } catch (error) {
    if (error instanceof CandidateError)
      return { status: 'FAIL', reason: error.message, checkerVersion: VERSION };
    return {
      status: 'HARNESS_ERROR',
      reason: 'Trusted fixture checker failed unexpectedly; no verdict is available',
      checkerVersion: VERSION,
    };
  }
}
