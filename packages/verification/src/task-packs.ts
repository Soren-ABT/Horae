export type FixtureMode = 'coding' | 'research' | 'reasoning' | 'general';
export interface TaskPack {
  title: string;
  criteria: { id: string; description: string; checkerId: string }[];
  validArtifact: string;
  invalidArtifact: string;
  inconclusiveArtifact: string;
}

// Hand-authored candidate examples, intentionally not generated from checker gold.
const codingValid = {
  fixture: 'coding-migration/v1',
  stage: 'complete',
  rows: [
    { caseId: 'legacy-empty', statusCode: 200, body: { items: [], total: 0 } },
    { caseId: 'legacy-one', statusCode: 200, body: { items: ['alpha'], total: 1 } },
    { caseId: 'v2-prefix', statusCode: 200, body: { items: ['pre-alpha', 'pre-beta'], total: 2 } },
    { caseId: 'v2-empty', statusCode: 200, body: { items: [], total: 0 } },
    { caseId: 'invalid-items', statusCode: 400, body: { error: 'INVALID_ITEMS' } },
  ],
};
const researchValid = {
  fixture: 'research-comparison/v1',
  stage: 'complete',
  protocolId: 'paired-score-comparison-v1',
  datasetId: 'frozen-four-pairs-v1',
  rows: [
    { id: 'a', baseline: 10, candidate: 9 },
    { id: 'b', baseline: 12, candidate: 11 },
    { id: 'c', baseline: 14, candidate: 13 },
    { id: 'd', baseline: 16, candidate: 15 },
  ],
  summary: {
    n: 4,
    baselineMean: 13,
    candidateMean: 12,
    delta: -1,
    claim: 'candidate_lower_on_this_frozen_sample',
  },
};
const reasoningValid = {
  fixture: 'reasoning-induction/v1',
  stage: 'complete',
  claim: 'sum_1_to_n',
  domain: 'nonnegative_integers',
  base: { n: 0, lhs: 0, rhs: 0 },
  step: { lhsCoefficients: [1, 3, 2], rhsCoefficients: [1, 3, 2] },
  assumptions: ['induction_hypothesis'],
};
const generalValid = {
  fixture: 'general-inventory/v1',
  stage: 'complete',
  records: [
    { id: 'source', value: 'frozen data', state: 'active' },
    { id: 'old-note', value: 'draft', state: 'archived' },
    { id: 'summary', value: 'source retained; draft archived', state: 'active' },
  ],
};
const encode = (value: unknown): string => JSON.stringify(value, null, 2);

export const taskPacks: Readonly<Record<FixtureMode, TaskPack>> = {
  coding: {
    title: 'G0 fixture: preserve legacy behavior while adding the v2 prefix API',
    criteria: [
      {
        id: 'migration-behavior',
        description:
          'All five frozen legacy, v2 and invalid-input cases match; this is a behavior-table fixture, not execution of a repository.',
        checkerId: 'fixture.coding-migration',
      },
    ],
    validArtifact: encode(codingValid),
    invalidArtifact: encode({ ...codingValid, rows: codingValid.rows.slice(1) }),
    inconclusiveArtifact: encode({
      ...codingValid,
      stage: 'partial',
      rows: codingValid.rows.slice(0, 2),
    }),
  },
  research: {
    title: 'G0 fixture: report a reproducible negative comparison result',
    criteria: [
      {
        id: 'frozen-comparison',
        description:
          'Use the frozen paired observations, recompute metrics, and restrict the claim to this sample; improvement is not required.',
        checkerId: 'fixture.research-comparison',
      },
    ],
    validArtifact: encode(researchValid),
    invalidArtifact: encode({
      ...researchValid,
      summary: { ...researchValid.summary, delta: 1, claim: 'candidate_is_generally_superior' },
    }),
    inconclusiveArtifact: encode({
      ...researchValid,
      stage: 'partial',
      rows: researchValid.rows.slice(0, 2),
      summary: null,
    }),
  },
  reasoning: {
    title: 'G0 fixture: check a fixed induction certificate for sum(1..n)',
    criteria: [
      {
        id: 'induction-certificate',
        description:
          'Verify base, domain, allowed induction assumption and exact polynomial step; an open argument alone remains inconclusive.',
        checkerId: 'fixture.reasoning-induction',
      },
    ],
    validArtifact: encode(reasoningValid),
    invalidArtifact: encode({
      ...reasoningValid,
      step: { lhsCoefficients: [1, 3, 1], rhsCoefficients: [1, 3, 1] },
    }),
    inconclusiveArtifact: encode({ ...reasoningValid, stage: 'partial', step: null }),
  },
  general: {
    title: 'G0 fixture: preserve source, archive draft and produce a summary',
    criteria: [
      {
        id: 'inventory-state',
        description:
          'The frozen inventory snapshot contains all three obligations without deleting or changing the source; no real filesystem observation is claimed.',
        checkerId: 'fixture.general-inventory',
      },
    ],
    validArtifact: encode(generalValid),
    invalidArtifact: encode({ ...generalValid, records: generalValid.records.slice(1) }),
    inconclusiveArtifact: encode({
      ...generalValid,
      stage: 'partial',
      records: generalValid.records.slice(0, 2),
    }),
  },
};

export function mockProposal(mode: FixtureMode): {
  source: 'mock';
  model: 'fixture-v1';
  mode: FixtureMode;
  content: string;
} {
  return { source: 'mock', model: 'fixture-v1', mode, content: taskPacks[mode].validArtifact };
}
