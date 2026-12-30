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

describe('optional report attribution in native replies', () => {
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
    const ref = nativeReportReference(packet)!;
    expect(output.split('\n')).toContain(nativeReportAdvertisement(ref));
    expect(output).toContain('可以直接输出答复正文');
    expect(output).toContain('readDialogueReport');
    expect(output).not.toContain(ROOT_PROPOSAL_EXAMPLE);
    expect(output).not.toContain('Only message will be shown');
  });

  it('does not bind an ambiguous example to the first of two reports', () => {
    const packet = { dialogueReports: [handoff, { ...handoff, workUnitId: 'another-unit' }] };
    const output = nativePacketReplyInstructions(template, packet, true, true);
    expect(output).not.toContain('HORAE_REPORT_RECEIPT_V1');
    expect(output).toContain('可以直接输出答复正文');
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
    expect(render({})).toContain('可以直接输出答复正文');
    expect(render({})).not.toContain(stage.proposal.nextStep);
    expect(render({ page: { stageIndex: { start: 10 } } })).not.toContain('valueMentions');
    expect(
      nativePacketReplyInstructions(
        template,
        { dialogueReports: [{ ...handoff, report }] },
        true,
        true,
        false,
        true,
      ),
    ).toContain('也可以直接输出正文');
  });

  it('ignores obsolete recovery messages and keeps ordinary replies direct', () => {
    const withProblem = (previousReplyProblem: string) =>
      nativePacketReplyInstructions(
        template,
        { dialogueReports: [{ ...handoff, previousReplyProblem }] },
        true,
        true,
      );
    expect(withProblem(reportReplyProblems.missingReceipt).split('\n')).not.toContain(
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
