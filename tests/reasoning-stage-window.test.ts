import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import {
  DialogueReportSchema,
  type DialogueAnswer,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { UserNextTurnResult, WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

type Fixture = ReturnType<typeof branchFixture>;
const fixtures: Fixture[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));
const question = '只评价筛选器对最终结果的贡献，保留各自的判断。';
const unitId = 'long-review';

function session(maxCalls: number) {
  const f = branchFixture(2500);
  fixtures.push(f);
  const taskId = randomUUID();
  f.engine.userCreate(taskId, {
    ...f.input,
    maxOutputTokens: 8192,
    priceProfile: { ...f.input.priceProfile, inputTokenCeiling: 32768, outputTokenCeiling: 8192 },
  });
  const task = f.current(taskId).view.task;
  f.engine.userReasoningStart({
    taskId,
    workUnitId: unitId,
    expectedRevision: task.revision,
    expectedRunId: null,
    expectedOwnerEpoch: task.ownerEpoch,
    question,
    maxCalls,
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
    runPolicy: { maxSteps: 80 },
  });
  const unit = () => f.engine.userReasoningGet({ taskId, workUnitId: unitId }).unit;
  const issue = () => f.issue(taskId);
  const send = (t: UserNextTurnResult, body: unknown) => {
    expect(t.execution, unit().reason ?? '').toBeTruthy();
    f.settle(t, body as WorkProposal);
  };
  const packet = (t: UserNextTurnResult) => {
    const { request } = JSON.parse(f.artifacts.read(t.turn!.requestArtifactHash).toString('utf8'));
    return JSON.parse(request.prompt.split('\n').at(-1));
  };
  return { f, taskId, unit, issue, send, packet };
}

function stageWithLongReasons(s: ReturnType<typeof session>, fullTerms = false) {
  s.send(s.issue(), {
    intent: {
      purpose: 'DIAGNOSE',
      subject: '筛选器',
      deliverable: question,
      requirements: ['评议现有实验的因果归因'],
      stageGoal: 'EVALUATION',
    },
    relation: 'START',
    affected: [],
  });
  const first = s.issue(),
    ref = first.turn!.id + '#sample';
  const speech = (message: string) => ({
    proposal: proposal('candidate', message),
    points: [],
    replies: [],
    followUps: [],
  });
  s.send(first, {
    ...speech('初步倾向保留筛选器，需要区分整个流程的效果。'),
    points: [
      {
        id: 'sample',
        text: '混合流程改善未能说明筛选器单独有效。',
        basis: '推断',
        kind: 'finding',
        conditions: ['下游搜索同时改变'],
        sources: [],
        addresses: ['q1'],
      },
    ],
  });
  s.send(s.issue(), {
    ...speech('同一筛选器，换掉下游搜索也能改变结果。'),
    replies: [
      {
        target: ref,
        disposition: 'PARTIAL',
        reason: '独立贡献仍未知。',
        checks: [
          {
            requirement: 'q1',
            method: 'SCENARIO',
            probe: '固定筛选器并更换局部搜索。',
            observed: '计算预算分配随之改变。',
            consequence: '整套流程的结果不能单独归因。',
          },
        ],
      },
    ],
  });
  const offer = s.issue();
  const stage = {
    kind: 'PROPOSE' as const,
    actionKind: 'REVIEW' as const,
    nextStep: '交回对因果主张的评议。'.repeat(fullTerms ? 86 : 1),
    use: '用于限定论文里的归因表述。'.repeat(fullTerms ? 76 : 1),
    items: [{ requirement: 'q1', refs: [ref], status: 'ANSWERED' as const }],
    reservations: Array.from({ length: 16 }, (_, i) => ({
      ref,
      impact: 'LIMITS_CONCLUSION' as const,
      reason: '预处理成本应摊入比较。'.repeat(50) + '条款' + i,
    })),
  };
  const answer: DialogueAnswer['stage'] = stage;
  s.send(offer, { ...speech('整体收益不能独立归因于筛选器，逐项限定如下。'), stage: answer });
  expect(s.unit().reason).toBeNull();
  expect(Buffer.byteLength(JSON.stringify(stage))).toBeGreaterThan(32768 - 8192);
  return { turnId: offer.turn!.id, stage };
}

function review(turnId: string) {
  return {
    proposal: proposal('candidate', '两人对筛选器仍有不同预期，现有证据足以报告归因边界。'),
    points: [],
    replies: [],
    followUps: [],
    stage: {
      kind: 'ASSESS',
      offerTurnId: turnId,
      readiness: 'READY',
      reason: '逐条评议只约束归因结论。',
      reservations: [],
    },
  };
}

it('reviews the exact long offer after reading each of its contiguous pages', () => {
  const s = session(48);
  const offered = stageWithLongReasons(s);
  let t = s.issue();
  const contents: string[] = [];
  let expectedOffset = 0;
  for (;;) {
    expect(t.execution, s.unit().reason ?? '').toBeTruthy();
    expect(t.turn!.reasoning!.dialogue).toMatchObject({ seat: 'B', position: 4 });
    const p = s.packet(t),
      page = p.stageOfferPage;
    expect(page).toMatchObject({ turnId: offered.turnId, offset: expectedOffset });
    expect(page.content.length).toBeGreaterThan(0);
    contents.push(page.content);
    expectedOffset += Array.from(page.content).length;
    if (page.nextOffset === null) {
      expect(expectedOffset).toBe(page.total);
      break;
    }
    expect(page.nextOffset).toBe(expectedOffset);
    s.send(t, {
      readDiscussion: { kind: 'stage_offer', turnId: offered.turnId, offset: page.nextOffset },
    });
    t = s.issue();
  }
  expect(contents.length).toBeGreaterThan(1);
  expect(JSON.parse(contents.join(''))).toMatchObject({
    turnId: offered.turnId,
    proposal: offered.stage,
  });
  s.send(t, review(offered.turnId));
  const u = s.unit();
  expect(u.dialogue!.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { stage: { state: 'READY', proposal: offered.stage } },
  });
  expect(u.dialogue!.reportArtifactHash).toBeTruthy();
  expect(s.issue().turn!.dialogueReportWorkUnitId).toBe(unitId);
});

it('corrects a reservation pair only after the reviewer has received the offer and keeps the complete answer shape', () => {
  const s = session(48);
  const { turnId, stage } = stageWithLongReasons(s);
  const index = stage.reservations.length - 1;
  const id = turnId + '#reservation-' + (index + 1);
  const { ref, impact, reason } = stage.reservations[index]!;
  const answer = review(turnId);
  const assess = (claim: string) => ({
    ...answer,
    stage: { ...answer.stage, reservations: [{ respondsTo: id, ref: claim, impact, reason }] },
  });
  let t = s.issue();
  expect(s.packet(t).stageOfferPage.nextOffset).toBeGreaterThan(0);
  s.send(t, assess(id));
  t = s.issue();
  expect(s.packet(t).correction).toContain('按相同下标配对');
  expect(s.packet(t).correction).not.toContain(id);
  for (
    let page = s.packet(t).stageOfferPage;
    page.nextOffset !== null;
    page = s.packet(t).stageOfferPage
  ) {
    s.send(t, { readDiscussion: { kind: 'stage_offer', turnId, offset: page.nextOffset } });
    t = s.issue();
  }
  s.send(t, assess(id));
  t = s.issue();
  const hint = s.packet(t).correction;
  expect(hint).toContain(JSON.stringify({ respondsTo: id, ref }));
  expect(hint).toContain('顶层 followUps');
  const { followUps, ...missing } = assess(ref);
  s.send(t, missing);
  t = s.issue();
  expect(s.packet(t).correction).toContain('顶层 followUps 数组，没有后续核查时填 []');
  s.send(t, { ...missing, followUps });
  expect(s.unit().dialogue?.outcome).toMatchObject({ report: { stage: { state: 'READY' } } });
});

it.each([5, 48])(
  'returns an unconfirmed, durable result if a reviewer declares readiness after reading only the first page (allowance %i)',
  (allowance) => {
    const s = session(allowance);
    const offered = stageWithLongReasons(s);
    const t = s.issue();
    expect(t.execution, s.unit().reason ?? '').toBeTruthy();
    const page = s.packet(t).stageOfferPage;
    expect(page.turnId).toBe(offered.turnId);
    expect(page.nextOffset).toBeGreaterThan(0);
    s.send(t, review(offered.turnId));
    const u = s.unit();
    expect(u.dialogue!.outcome).toMatchObject({
      kind: 'LIMITED',
      report: { stage: { state: 'UNCONFIRMED', proposal: offered.stage } },
    });
    expect(u.dialogue!.reportArtifactHash).toBeTruthy();
    expect(s.issue().turn!.dialogueReportWorkUnitId).toBe(unitId);
  },
);

it('returns the original offer without inventing a review if the last funded call requests another page', () => {
  const s = session(5);
  const offered = stageWithLongReasons(s, true);
  const last = s.issue();
  expect(last.execution, s.unit().reason ?? '').toBeTruthy();
  const page = s.packet(last).stageOfferPage;
  expect(page.nextOffset).toBeGreaterThan(0);
  s.send(last, {
    readDiscussion: { kind: 'stage_offer', turnId: offered.turnId, offset: page.nextOffset },
  });
  const parent = s.issue();
  const u = s.unit();
  expect(u.callsAllocated).toBe(5);
  expect(u.dialogue!.discussion!.results).toEqual([]);
  expect(u.dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'CALL_ALLOWANCE',
      discussionResults: [],
      stage: { state: 'UNCONFIRMED', offerTurnId: offered.turnId, proposal: offered.stage },
    },
  });
  if (u.dialogue!.outcome?.kind !== 'LIMITED') throw new Error('missing limited report');
  expect(u.dialogue!.outcome.report.stage?.review).toBeUndefined();
  expect(u.dialogue!.reportArtifactHash).toBeTruthy();
  expect(parent.turn!.dialogueReportWorkUnitId).toBe(unitId);
  const ownerEntry = (turn: UserNextTurnResult) =>
    JSON.parse(
      turn
        .execution!.request.prompt.split('BEGIN_TASK_PACKET\n')[1]!
        .split('\nEND_TASK_PACKET')[0]!,
    ).dialogueReports[0];
  const entry = ownerEntry(parent);
  const sealed = s.f.artifacts.read(entry.reportArtifactHash).toString('utf8');
  expect(DialogueReportSchema.parse(JSON.parse(sealed))).toEqual(u.dialogue!.outcome.report);
  expect(entry.report.decisions).toEqual([
    expect.objectContaining({ seat: 'A', turnId: offered.turnId }),
  ]);
  expect(entry.report.stage).toBeUndefined();
  expect(entry.page.stageIndex).toMatchObject({
    state: 'UNCONFIRMED',
    interruptedRead: { offerTurnId: offered.turnId, readRequestTurnId: last.turn!.id },
  });
  const offset = entry.page.stageIndex.proposal;
  s.send(parent, {
    ...proposal('progress', '查看提案原件中尚未核对的条件。'),
    readDialogueReport: {
      workUnitId: unitId,
      reportArtifactHash: entry.reportArtifactHash,
      offset,
    },
  });
  const recalled = ownerEntry(s.issue());
  expect(recalled.reportArtifactHash).toBe(entry.reportArtifactHash);
  expect(recalled.page.offset).toBe(offset);
  expect(recalled.page.content).toBe(sealed.slice(offset, offset + recalled.page.content.length));
});

it('does not credit the unseen middle of an offer when a reviewer jumps from its first page to its tail', () => {
  const s = session(48);
  const offered = stageWithLongReasons(s);
  const first = s.issue();
  const initial = s.packet(first).stageOfferPage;
  const tailStart = initial.total - 8;
  expect(tailStart).toBeGreaterThan(initial.nextOffset);
  s.send(first, {
    readDiscussion: { kind: 'stage_offer', turnId: offered.turnId, offset: tailStart },
  });
  const tail = s.issue();
  expect(s.packet(tail).stageOfferPage).toMatchObject({ offset: tailStart, nextOffset: null });
  s.send(tail, review(offered.turnId));
  expect(s.unit().dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: { stage: { state: 'UNCONFIRMED', proposal: offered.stage } },
  });
});
