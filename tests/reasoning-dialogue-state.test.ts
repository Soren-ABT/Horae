import { describe, expect, it } from 'vitest';
import type { CollaborationSlot } from '../packages/contracts/src/collaboration.js';
import { StartUserReasoningInputSchema } from '../packages/contracts/src/reasoning-assist.js';
import {
  BilateralDialogueStateSchema,
  ReasoningDiscussionCallLimit,
  ReasoningDialogueMinimumCalls,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueSeat,
} from '../packages/contracts/src/reasoning-dialogue.js';
import {
  acceptDialogueReply,
  advanceDialogue,
  createBilateralDialogueState,
  dialogueRequiredReplies,
  dialogueRound,
  dialogueVisibleReplies,
  parseDialogueSubmission,
  previousDiscussion,
} from '../packages/kernel/src/reasoning-dialogue.js';
import { artifactRetentionPolicy } from '../packages/kernel/src/artifact-retention-policy.js';

const digest = 'a'.repeat(64);
const source = 'm03-original';
const price = { numerator: 0, denominator: 1 };
const rates = {
  input: price,
  output: price,
  cachedInput: price,
  cacheWriteShort: price,
  cacheWriteLong: price,
};
const slot: CollaborationSlot = {
  modelBinding: {
    provider: 'anthropic',
    model: 'offline-dialogue',
    revision: 1,
    connectionId: 'connection',
    connectionRevision: 1,
    endpoint: 'https://fixtures.invalid',
    adapterProfile: 'text-single-standard-no-tools-v1',
    priceProfileId: 'price',
    priceProfileRevision: 1,
    priceProfileHash: digest,
  },
  priceProfile: {
    id: 'price',
    provider: 'anthropic',
    model: 'offline-dialogue',
    revision: 1,
    currency: 'USD',
    unit: 'microUSD',
    usageProfile: 'anthropic-messages-text-v1',
    requestShape: 'text-single-standard-no-tools-v1',
    rates,
    fixedRequestMicroUsd: 1,
    inputTokenCeiling: 8192,
    outputTokenCeiling: 1024,
    provenance: { kind: 'user-configured', reference: 'Offline fixture' },
  },
  maxOutputTokens: 1024,
};

function setup() {
  return createBilateralDialogueState({ purpose: 'EXPLORE' }, { A: slot, B: slot });
}

function answer(message: string, patch: Partial<DialogueAnswer> = {}): DialogueAnswer {
  return {
    proposal: {
      version: 1,
      kind: 'candidate',
      message,
      frontier: { summary: message, nextSteps: [], unresolved: [] },
    },
    points: [{ id: 'p1', text: message, basis: '原件', sources: [source], conditions: [] }],
    replies: [],
    followUps: [],
    ...patch,
  };
}

function submit(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  result: DialogueAnswer,
  sources = new Set([source]),
) {
  dialogueRound(state).snapshotHash = digest;
  const turnId = state.phase + '-' + state.round + '-' + seat;
  return acceptDialogueReply(
    state,
    {
      version: state.version,
      phase: state.phase,
      round: state.round,
      generation: state.generation,
      seat,
      snapshotHash: digest,
    },
    { seat, turnId, operationId: 'operation-' + turnId, artifactHash: digest, answer: result },
    sources,
  );
}

function respondTo(
  state: BilateralDialogueState,
  seat: DialogueSeat,
  message: string,
  followUps: DialogueAnswer['followUps'] = [],
) {
  return answer(message, {
    replies: dialogueRequiredReplies(state, seat).map((target) => ({
      target,
      disposition: 'PARTIAL',
      reason: 'Conditional on the scope of the original material.',
    })),
    followUps,
  });
}

function beforeResponse() {
  const draftA = submit(setup(), 'A', answer('Integer programming for small examples'));
  const draftB = submit(draftA, 'B', answer('Decompose by workshop'));
  const review = advanceDialogue(draftB, 'Which routes should we retain?', 4);
  const reviewB = submit(review, 'B', answer('Preserve global optimum as a separate question'));
  const reviewA = submit(reviewB, 'A', answer('M03 crosses both workshops'));
  return advanceDialogue(reviewA, 'Which routes should we retain?', 2);
}

describe('complete discussion rounds', () => {
  function start() {
    return createBilateralDialogueState(
      { purpose: 'EXPLORE', minDiscussionRounds: 4 },
      { A: slot, B: slot },
    );
  }

  function open(state: BilateralDialogueState, callsLeft: number) {
    const a = submit(state, 'A', answer('Compare feasible schedules on a fixed objective'));
    expect(advanceDialogue(a, 'Question', callsLeft)).toBe(a);
    const b = submit(a, 'B', answer('Specify the feasible-set comparison'));
    const sealed = advanceDialogue(b, 'Question', callsLeft);
    expect(sealed.phase).toBe('RESPOND');
    expect(sealed.discussion?.results).toHaveLength(state.discussion!.results.length);
    return sealed;
  }

  function exchange(
    state: BilateralDialogueState,
    seat: DialogueSeat,
    ownOnly = false,
    followUps: DialogueAnswer['followUps'] = [],
  ) {
    const ref = state.rounds.at(-2)!.replies[ownOnly ? seat : 'A']!.turnId + '#p1';
    return submit(
      state,
      seat,
      answer('The comparison uses the same objective', {
        replies: dialogueRequiredReplies(state, seat).map((target) => ({
          target,
          disposition: 'ACCEPT',
          reason: 'The objective applies under the stated constraints',
        })),
        followUps,
        discussion: { status: followUps.length ? 'CONTINUE' : 'RESOLVED', agreedRefs: [ref] },
      }),
    );
  }

  it('waits for four full exchanges and continues when a consequential check remains', () => {
    let state = start();
    for (let number = 1; number <= 5; number++) {
      const opened = open(state, 22 - 4 * number + 2);
      const checkedA = exchange(opened, 'A');
      expect(checkedA.discussion?.results).toHaveLength(number - 1);
      const checkedB = exchange(
        checkedA,
        'B',
        false,
        number === 4
          ? [
              {
                target: 'p1',
                clue: 'A setup cost can outlast a period',
                check: 'Construct a feasible two-period counterexample with the same objective',
                impact: 'A counterexample would invalidate independent per-period scheduling',
                sources: [],
              },
            ]
          : [],
      );
      state = advanceDialogue(checkedB, 'Question', 22 - 4 * number);
      expect(state.discussion!.results.at(-1)).toMatchObject({
        number,
        agreedRefs: [`DRAFT-${2 * (number - 1)}-A#p1`],
      });
      expect(BilateralDialogueStateSchema.safeParse(state).success).toBe(true);
      if (number < 5) {
        expect(state.phase).toBe('DRAFT');
        expect(state.outcome).toBeUndefined();
        expect(previousDiscussion(state)?.agreed[0]?.text).toContain('fixed objective');
      }
      if (number === 4) expect(state.focus?.impact).toContain('invalidate independent');
    }
    expect(state.outcome).toMatchObject({
      kind: 'CONVERGED',
      report: { discussionResults: [{ number: 5, agreedRefs: ['DRAFT-8-A#p1'] }] },
    });
  });

  it('keeps a finished exchange without presenting unsupported agreement as a conclusion', () => {
    let state = start();
    for (let number = 1; number <= 4; number++) {
      const opened = open(state, 32);
      const checked = exchange(exchange(opened, 'A', true), 'B', true);
      state = advanceDialogue(checked, 'Question', 32);
    }
    expect(state.discussion?.results).toHaveLength(4);
    expect(state.discussion?.results.at(-1)?.agreedRefs).toEqual([]);
    expect(state.outcome).toEqual({
      kind: 'STOPPED',
      reason: 'REASONING_DISCUSSION_NO_NEXT_CHECK',
    });
  });
});

describe('production bilateral dialogue rules', () => {
  it('uses a separate budget default and strict versioned answer and recall envelopes', () => {
    const input = {
      taskId: 'task',
      workUnitId: 'unit',
      question: 'What routes are there?',
      expectedRevision: 1,
      expectedRunId: null,
      expectedOwnerEpoch: 1,
    };
    expect(StartUserReasoningInputSchema.parse(input).maxCalls).toBe(4);
    expect(
      StartUserReasoningInputSchema.parse({
        ...input,
        execution: { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE' },
      }).maxCalls,
    ).toBe(ReasoningDiscussionCallLimit);
    expect(
      StartUserReasoningInputSchema.parse({
        ...input,
        execution: { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE' },
        maxCalls: 6,
      }).maxCalls,
    ).toBe(6);
    expect(parseDialogueSubmission(JSON.stringify({ recall: { kind: 'history' } }))).toEqual({
      recall: { kind: 'history', offset: 0 },
    });
    const fenced =
      '\x60\x60\x60json\n' + JSON.stringify(answer('Complete reply')) + '\n\x60\x60\x60';
    expect(parseDialogueSubmission(fenced)).toEqual(answer('Complete reply'));
    expect(() => parseDialogueSubmission(fenced + '\nExtra prose')).toThrow(/complete JSON/);
    expect(() => parseDialogueSubmission('{"proposal":')).toThrow(/complete JSON/);
    expect(() =>
      parseDialogueSubmission(
        JSON.stringify({ ...answer('draft'), tool: { name: 'workspace.edit' } }),
      ),
    ).toThrow(/protocol/);
  });

  it('seals each pair, rejects unread claims and unanswered objections, and retains unused drafts', () => {
    const first = submit(setup(), 'B', answer('Decompose by workshop'));
    expect(dialogueVisibleReplies(first)).toEqual([]);
    expect(advanceDialogue(first, 'Question', 7)).toBe(first);
    expect(() => submit(first, 'A', answer('I saw the source'), new Set())).toThrow(/not visible/);
    expect(() => submit(first, 'B', answer('different answer'))).toThrow(/already has/);
    let state = beforeResponse();
    expect(dialogueVisibleReplies(state).map((receipt) => receipt.turnId)).toEqual([
      'DRAFT-0-A',
      'DRAFT-0-B',
      'CRITIQUE-1-A',
      'CRITIQUE-1-B',
    ]);
    expect(dialogueRequiredReplies(state, 'B')).toEqual(['CRITIQUE-1-A#p1']);
    expect(() => submit(state, 'B', answer('No response to the critical statement'))).toThrow(
      /omits a required/,
    );
    for (const seat of ['A', 'B'] as const) {
      state = submit(
        state,
        seat,
        respondTo(state, seat, 'Feasible after reserving nonoverlapping times for M03'),
      );
    }
    state = advanceDialogue(state, 'Which routes should we retain?', 0);
    expect(state.outcome?.kind).toBe('CONVERGED');
    if (state.outcome?.kind !== 'CONVERGED') throw new Error('Expected finalized report');
    expect(state.outcome.report.points).toContainEqual(
      expect.objectContaining({
        text: 'Integer programming for small examples',
        status: 'UNREVIEWED',
      }),
    );
    expect(state.outcome.report.replies).toContainEqual(
      expect.objectContaining({
        target: 'CRITIQUE-1-A#p1',
        disposition: 'PARTIAL',
      }),
    );
    expect(BilateralDialogueStateSchema.parse(state)).toEqual(state);
    expect(
      artifactRetentionPolicy('reasoning-dialogue-report', state.outcome.report).edges,
    ).toContainEqual(expect.objectContaining({ hash: digest, format: 'model-output' }));
  });

  it('spends a further pair on a source-backed unresolved issue and deduplicates its replay', () => {
    const follow = {
      target: 'CRITIQUE-1-A#p1',
      clue: 'M03 appears in both workshop rows',
      check: 'Compare the two intervals',
      impact:
        'Disjoint intervals preserve conditional feasibility. Overlap invalidates the proposed decomposition.',
      sources: [source],
    };
    let state = beforeResponse();
    state = submit(
      state,
      'A',
      respondTo(state, 'A', 'Feasibility is contingent on M03.', [follow]),
    );
    state = submit(state, 'B', respondTo(state, 'B', 'The answer depends on shared equipment.'));
    const stopped = advanceDialogue(state, 'Question', 1);
    expect(stopped.outcome?.kind).toBe('STOPPED');
    state = advanceDialogue(state, 'Question', 2);
    expect(state.phase).toBe('FOCUS');
    expect(state.focus?.pointRef).toBe(follow.target);
    state = submit(
      state,
      'A',
      respondTo(state, 'A', 'Original evidence supports nonoverlapping intervals.'),
    );
    state = submit(
      state,
      'B',
      respondTo(state, 'B', 'Original evidence supports nonoverlap.', [
        { ...follow, check: 'Compare the two intervals.' },
      ]),
    );
    expect(advanceDialogue(state, 'Question', 20).outcome?.kind).toBe('CONVERGED');
  });

  it('keeps a deferred critical issue open unless a conclusion explicitly limits its scope', () => {
    const start = beforeResponse();
    const b = respondTo(start, 'B', 'Retain independent scheduling under its scope.');
    const target = b.replies[0]!.target;
    const reason = 'A true overall optimum needs a joint objective that we have not been given.';
    b.replies = [{ target, disposition: 'DEFER', reason }];
    const first = submit(
      start,
      'A',
      respondTo(start, 'A', 'The source describes a shared device.'),
    );
    const pair = submit(first, 'B', b);
    expect(advanceDialogue(pair, 'Question', 0).outcome).toEqual({
      kind: 'STOPPED',
      reason: 'REASONING_DIALOGUE_RESTART_ALLOWANCE',
    });
    const waiting = advanceDialogue(pair, 'Question', ReasoningDialogueMinimumCalls);
    expect(waiting.outcome).toEqual({ kind: 'NEEDS_INPUT', reason });
    b.points = [
      {
        ...b.points[0]!,
        kind: 'finding',
        target,
        conditions: ['Only feasible schedules, without a global optimality claim.'],
      },
    ];
    const scoped = advanceDialogue(submit(first, 'B', b), 'Question', 0);
    expect(scoped.outcome?.kind).toBe('CONVERGED');
    if (scoped.outcome?.kind !== 'CONVERGED') throw new Error('Expected a scoped result');
    expect(scoped.outcome.report.unresolved).toContain(reason);
    expect(scoped.outcome.report.points).toContainEqual(
      expect.objectContaining({
        ref: target,
        status: 'UNRESOLVED',
      }),
    );
  });

  it('asks for a required user fact before spending another pair on a focus', () => {
    const first = beforeResponse();
    const check = respondTo(first, 'A', 'We need to know whether the closing time is firm.', [
      {
        target: 'CRITIQUE-1-A#p1',
        sources: [source],
        clue: 'There is one shared fixture.',
        check: 'Check for setup after closing.',
        impact: 'Extra setup changes feasibility.',
      },
    ]);
    check.proposal.kind = 'needs_input';
    const second = submit(first, 'A', check);
    const complete = submit(second, 'B', respondTo(second, 'B', 'Feasible conditional on access.'));
    expect(advanceDialogue(complete, 'Question', ReasoningDialogueMinimumCalls).outcome).toEqual({
      kind: 'NEEDS_INPUT',
      reason: check.proposal.frontier.summary,
    });
  });

  it('requires an answer or an explicit scope for a no-new-finding conclusion', () => {
    const start = beforeResponse();
    const a = respondTo(start, 'A', 'No additional finding.');
    a.points = [];
    const b = respondTo(start, 'B', 'I agree with A.');
    b.points = [];
    const first = submit(start, 'A', a);
    expect(advanceDialogue(submit(first, 'B', b), 'Question', 0).outcome?.kind).toBe('STOPPED');
    b.points = [
      {
        id: 'coverage',
        basis: '推断',
        kind: 'no_gain',
        sources: [source],
        conditions: [],
        text: 'No additional coupling was found in the two workshops listed.',
      },
    ];
    expect(() => submit(first, 'B', b)).toThrow(/explicit coverage/);
    b.points[0]!.conditions = ['Compared both workshop records and the M03 condition.'];
    expect(advanceDialogue(submit(first, 'B', b), 'Question', 0).outcome?.kind).toBe('CONVERGED');
  });
});
