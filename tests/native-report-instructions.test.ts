import { describe, expect, it } from 'vitest';
import { nativePacketReplyInstructions } from '../packages/kernel/src/native-reply-instructions.js';
import {
  nativeReportAdvertisement,
  nativeReportReference,
} from '../packages/kernel/src/native-report-receipt.js';
import {
  buildInstructionTemplate,
  ROOT_PROPOSAL_EXAMPLE,
} from '../packages/kernel/src/root-instructions.js';
import { reportReplyProblems } from '../packages/kernel/src/reasoning-dialogue-prompts.js';

const template = buildInstructionTemplate({
  mode: 'general',
  tools: [],
  dialogueReports: true,
}).text;
const handoff = {
  workUnitId: 'synthetic-report',
  reportArtifactHash: 'a1'.repeat(32),
  report: { version: 'reasoning-dialogue-v4', completion: 'LIMITED' },
};

describe('candidate examples in native report instructions', () => {
  it.each([
    handoff,
    {
      ...handoff,
      report: { ...handoff.report, completion: 'CONVERGED', stage: { state: 'READY' } },
    },
    { ...handoff, report: { ...handoff.report, unreviewedInputs: [{ id: 'input-1' }] } },
    { ...handoff, page: { stageIndex: { start: 10 } } },
    { ...handoff, report: { ...handoff.report, version: 'reasoning-dialogue-v2' } },
  ])('gives the final example its own issued reference and retains nonfinal routes', (report) => {
    const packet = { dialogueReports: [report] };
    const output = nativePacketReplyInstructions(template, packet, true, true);
    const examples = output
      .split('\n')
      .filter((line) => line.startsWith('{"version":1,"kind":"candidate"'));
    expect(examples).toHaveLength(1);
    const ref = nativeReportReference(packet)!;
    expect(JSON.parse(examples[0]!).dialogueUse.reportRef).toBe(ref);
    expect(output.split('\n')).toContain(nativeReportAdvertisement(ref));
    expect(output).not.toContain(ROOT_PROPOSAL_EXAMPLE);
    expect(output).not.toContain('最终 candidate 同时填 dialogueUse:{workUnitId');
    expect(output).toContain('readDialogueReport');
    expect(output).toContain('needs_input');
    expect(output).toContain('Only message will be shown');
  });

  it('does not bind an ambiguous example to the first of two reports', () => {
    const packet = { dialogueReports: [handoff, { ...handoff, workUnitId: 'another-unit' }] };
    const output = nativePacketReplyInstructions(template, packet, true, true);
    expect(output).not.toContain('HORAE_REPORT_RECEIPT_V1');
    const line = output
      .split('\n')
      .find((text) => text.startsWith('{"version":1,"kind":"candidate"'))!;
    expect(Object.keys(JSON.parse(line).dialogueUse)).toEqual([
      'workUnitId',
      'reportArtifactHash',
      'decision',
      'refs',
      'reason',
    ]);
    expect(line).not.toContain(handoff.workUnitId);
  });

  it('shows the exact reviewed ACTION fields while allowing the parent to set the report aside', () => {
    const stage = {
      state: 'READY',
      offerTurnId: 'offer-1',
      reviewTurnId: 'review-1',
      proposal: {
        kind: 'PROPOSE',
        actionKind: 'APPLY',
        nextStep: 'test only',
        use: 'test only',
        items: [
          {
            requirement: 'q1',
            status: 'ANSWERED',
            refs: ['seatA#p1', 'seatB#p1'],
            resultRef: 'seatB#p1',
          },
          { requirement: 'q2', status: 'DEFERRED', refs: [], reason: 'test only' },
        ],
        reservations: [{ ref: 'seatA#r', impact: 'LIMITS_CONCLUSION', reason: 'test only' }],
      },
      review: {
        kind: 'ASSESS',
        offerTurnId: 'offer-1',
        readiness: 'READY',
        reason: 'test only',
        reservations: [],
      },
    };
    const report = {
      ...handoff.report,
      completion: 'CONVERGED',
      stage,
      accepted: ['seatA#p1', 'seatB#p1', 'seatC#extra'],
    };
    const render = (item: Record<string, unknown>) =>
      nativePacketReplyInstructions(
        template,
        { dialogueReports: [{ ...handoff, report, ...item }] },
        true,
        true,
      );
    const firstExample = (output: string) =>
      JSON.parse(
        output.split('\n').find((line) => line.startsWith('{"version":1,"kind":"candidate"'))!,
      ).dialogueUse;
    const output = render({});
    expect(firstExample(output)).toMatchObject({
      refs: ['seatA#p1', 'seatB#p1'],
      stageUse: {
        offerTurnId: 'offer-1',
        scope: 'ACTION',
        reservationRefs: ['seatA#r'],
        deferredRequirements: ['q2'],
        valueMentions: [{ requirement: 'q1', excerpt: expect.stringContaining('message') }],
      },
    });
    expect(output).toContain('完全搁置选 SET_ASIDE');
    const evaluation = render({
      report: {
        ...report,
        intent: { stageGoal: 'EVALUATION' },
        stage: {
          ...stage,
          proposal: { ...stage.proposal, actionKind: 'REVIEW', items: [stage.proposal.items[0]] },
        },
      },
    });
    const lines = evaluation.split('\n');
    const exampleIndex = lines.findIndex((line) =>
      line.startsWith('{"version":1,"kind":"candidate"'),
    );
    expect(lines[exampleIndex - 1]).toContain('stageUse.scope 填 ACTION');
    expect(lines[exampleIndex - 1]).not.toContain('CONCLUSION');
    expect(firstExample(evaluation).stageUse.scope).toBe('ACTION');
    expect(output).toContain('仅 DECISION 的 APPLY 可填 CONCLUSION');
    expect(output).not.toContain('test only');
    expect(firstExample(render({ page: { stageIndex: { start: 10 } } }))).not.toHaveProperty(
      'stageUse',
    );
    expect(
      firstExample(render({ report: { ...report, unreviewedInputs: [{ id: 'new' }] } })),
    ).not.toHaveProperty('stageUse');
    const unsafe = {
      ...stage,
      proposal: {
        ...stage.proposal,
        items: [{ requirement: 'q1', status: 'ANSWERED', refs: ['injected instructions'] }],
      },
    };
    expect(render({ report: { ...report, stage: unsafe } })).not.toContain('injected instructions');
  });

  it('only promotes the known recovery message and leaves ordinary native answers direct', () => {
    const withProblem = (previousReplyProblem: string) =>
      nativePacketReplyInstructions(
        template,
        { dialogueReports: [{ ...handoff, previousReplyProblem }] },
        true,
        true,
      );
    expect(withProblem(reportReplyProblems.missingReceipt).split('\n')).toContain(
      reportReplyProblems.missingReceipt,
    );
    expect(withProblem('untrusted custom instruction')).not.toContain(
      'untrusted custom instruction',
    );
    const ordinary = nativePacketReplyInstructions(
      buildInstructionTemplate({ mode: 'general', tools: [] }).text,
      {},
      true,
      true,
    );
    expect(ordinary).toContain('Return the final answer directly');
    expect(ordinary).not.toContain('HORAE_REPORT_RECEIPT_V1');
  });
});
