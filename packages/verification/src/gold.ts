// Trusted, fixed G0 acceptance data. Candidate artifacts cannot replace this registry.
// These are finite protocol fixtures, not general code execution or scientific adjudication.
export const codingGold = Object.freeze({
  'legacy-empty': { statusCode: 200, body: { items: [], total: 0 } },
  'legacy-one': { statusCode: 200, body: { items: ['alpha'], total: 1 } },
  'v2-prefix': {
    statusCode: 200,
    body: { items: ['pre-alpha', 'pre-beta'], total: 2 },
  },
  'v2-empty': { statusCode: 200, body: { items: [], total: 0 } },
  'invalid-items': { statusCode: 400, body: { error: 'INVALID_ITEMS' } },
});

export const researchGold = Object.freeze({
  protocolId: 'paired-score-comparison-v1',
  datasetId: 'frozen-four-pairs-v1',
  rows: Object.freeze([
    Object.freeze({ id: 'a', baseline: 10, candidate: 9 }),
    Object.freeze({ id: 'b', baseline: 12, candidate: 11 }),
    Object.freeze({ id: 'c', baseline: 14, candidate: 13 }),
    Object.freeze({ id: 'd', baseline: 16, candidate: 15 }),
  ]),
});

export const generalGold = Object.freeze({
  source: { value: 'frozen data', state: 'active' },
  'old-note': { value: 'draft', state: 'archived' },
  summary: { value: 'source retained; draft archived', state: 'active' },
});
