import { describe, expect, it } from 'vitest';
import {
  checkArtifact,
  mockProposal,
  taskPacks,
  type FixtureMode,
} from '../packages/verification/src/index.js';

const modes: FixtureMode[] = ['coding', 'research', 'reasoning', 'general'];
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const checker = (mode: FixtureMode): string => taskPacks[mode].criteria[0]!.checkerId;
const check = (mode: FixtureMode, value: unknown) =>
  checkArtifact(checker(mode), bytes(JSON.stringify(value)));
const valid = (mode: FixtureMode): any => JSON.parse(taskPacks[mode].validArtifact);

describe('trusted G0 task packs', () => {
  it.each(modes)(
    '%s independently distinguishes valid, invalid, and insufficient evidence',
    (mode) => {
      const pack = taskPacks[mode];
      expect(checkArtifact(checker(mode), bytes(pack.validArtifact)).status).toBe('PASS');
      expect(checkArtifact(checker(mode), bytes(pack.invalidArtifact)).status).toBe('FAIL');
      expect(checkArtifact(checker(mode), bytes(pack.inconclusiveArtifact)).status).toBe(
        'INCONCLUSIVE',
      );
    },
  );

  it.each(modes)('%s cannot promote itself by appending a PASS or completed field', (mode) => {
    expect(check(mode, { ...valid(mode), status: 'PASS' }).status).toBe('FAIL');
    expect(check(mode, { ...valid(mode), completed: true }).status).toBe('FAIL');
  });

  it('reports unknown checkers, undecodable bytes, and malformed JSON as harness errors', () => {
    expect(
      checkArtifact('untrusted.model-grader', bytes(taskPacks.coding.validArtifact)).status,
    ).toBe('HARNESS_ERROR');
    expect(checkArtifact(checker('coding'), Uint8Array.of(0xff, 0xfe)).status).toBe(
      'HARNESS_ERROR',
    );
    expect(checkArtifact(checker('coding'), bytes('{"fixture":')).status).toBe('HARNESS_ERROR');
    expect(checkArtifact(checker('coding'), new Uint8Array(65_537)).status).toBe('HARNESS_ERROR');
  });

  it('rejects a parseable but invalid artifact instead of treating it as an empty successful check', () => {
    for (const value of [null, [], {}, 'PASS', true]) {
      expect(check('coding', value).status).toBe('FAIL');
    }
  });

  it('allows object-key reordering without accepting extra fields', () => {
    const candidate = valid('coding');
    candidate.rows[0].body = { total: 0, items: [] };
    expect(check('coding', candidate).status).toBe('PASS');
    candidate.rows[0].body.debug = 'not in the frozen response';
    expect(check('coding', candidate).status).toBe('FAIL');
  });

  it('cannot substitute duplicate cases for missing migration coverage', () => {
    const candidate = valid('coding');
    candidate.rows[4] = candidate.rows[0];
    expect(check('coding', candidate).status).toBe('FAIL');
  });

  it('rejects legacy regressions even when the v2 cases pass', () => {
    const candidate = valid('coding');
    candidate.rows[1].body.items = ['pre-alpha'];
    expect(check('coding', candidate).status).toBe('FAIL');
    candidate.stage = 'partial';
    expect(check('coding', candidate).status).toBe('FAIL');
  });

  it('accepts a correctly reported negative scientific result', () => {
    const result = check('research', valid('research'));
    expect(result.status).toBe('PASS');
    expect(result.reason).toContain('negative result');
  });

  it('rejects data substitution even if the report arithmetic is internally consistent', () => {
    const candidate = valid('research');
    candidate.rows.forEach((row: { candidate: number }) => {
      row.candidate += 2;
    });
    candidate.summary.candidateMean = 14;
    candidate.summary.delta = 1;
    expect(check('research', candidate).status).toBe('FAIL');
  });

  it('rejects overgeneralization without changing a correctly calculated metric', () => {
    const candidate = valid('research');
    candidate.summary.claim = 'candidate_is_always_worse';
    expect(check('research', candidate).status).toBe('FAIL');
  });

  it('keeps incomplete observations inconclusive and rejects a fabricated complete summary', () => {
    const candidate = JSON.parse(taskPacks.research.inconclusiveArtifact);
    expect(check('research', candidate).status).toBe('INCONCLUSIVE');
    candidate.stage = 'complete';
    candidate.summary = valid('research').summary;
    expect(check('research', candidate).status).toBe('FAIL');
  });

  it('requires the fixed theorem domain and permitted assumptions', () => {
    const candidate = valid('reasoning');
    candidate.domain = 'all_real_numbers';
    expect(check('reasoning', candidate).status).toBe('FAIL');
    candidate.domain = 'nonnegative_integers';
    candidate.assumptions.push('the_goal_is_true');
    expect(check('reasoning', candidate).status).toBe('FAIL');
  });

  it('rejects equal but incorrect proof polynomials and hidden code', () => {
    const candidate = valid('reasoning');
    candidate.step = { lhsCoefficients: [0, 0, 0], rhsCoefficients: [0, 0, 0] };
    expect(check('reasoning', candidate).status).toBe('FAIL');
    expect(check('reasoning', { ...valid('reasoning'), code: 'process.exit(0)' }).status).toBe(
      'FAIL',
    );
  });

  it('rejects missing protected source and incorrect final-state actions', () => {
    const candidate = valid('general');
    candidate.records[0].state = 'archived';
    expect(check('general', candidate).status).toBe('FAIL');
    candidate.stage = 'partial';
    expect(check('general', candidate).status).toBe('FAIL');
  });

  it.each(modes)('%s mock returns explicitly labelled proposals without a verdict', (mode) => {
    const proposal = mockProposal(mode);
    expect(proposal.source).toBe('mock');
    expect(proposal.mode).toBe(mode);
    expect(proposal.content).toBe(taskPacks[mode].validArtifact);
    expect(proposal).not.toHaveProperty('status');
    expect(proposal).not.toHaveProperty('accepted');
  });
});
