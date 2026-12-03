import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import type { UserNextTurnResult, WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const inputWindow = 32768;
const outputAllowance = 8192;
const unitId = 'long-speech';
const message = (turn: number) =>
  '首句' + turn + '监测数据与适用情况。'.repeat(835) + '末句' + turn;
const speech = (turn: number) => ({
  proposal: { ...proposal('candidate', '当前判断'), message: message(turn) },
  points: [],
  replies: [],
  followUps: [],
});

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));
function setup() {
  const f = branchFixture(800);
  fixtures.push(f);
  const taskId = randomUUID();
  f.engine.userCreate(taskId, {
    ...f.input,
    maxOutputTokens: outputAllowance,
    priceProfile: {
      ...f.input.priceProfile,
      inputTokenCeiling: inputWindow,
      outputTokenCeiling: outputAllowance,
    },
  });
  const task = f.current(taskId).view.task;
  const unit = () => f.engine.userReasoningGet({ taskId, workUnitId: unitId }).unit;
  f.engine.userReasoningStart({
    taskId,
    workUnitId: unitId,
    expectedRevision: task.revision,
    expectedOwnerEpoch: task.ownerEpoch,
    expectedRunId: null,
    question: '请评价监测样例并指出适用边界。',
    maxCalls: 16,
    runPolicy: { maxSteps: 25 },
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
  });
  const issue = () => {
    const t = f.issue(taskId);
    expect(t.execution, unit().reason ?? '').toBeTruthy();
    const prompt = t.execution!.request.prompt;
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(inputWindow - outputAllowance);
    return { t, packet: JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) };
  };
  const send = (t: UserNextTurnResult, body: unknown) => f.settle(t, body as WorkProposal);
  send(issue().t, {
    relation: 'START',
    affected: [],
    intent: {
      purpose: 'DIAGNOSE',
      subject: '监测数据',
      deliverable: '报告判断的适用边界',
      requirements: ['给出审阅'],
      stageGoal: 'EVALUATION',
    },
  });
  return { issue, send, unit };
}

it('exchanges long arguments within a 32K input window and recalls the missing middle without dropping the stage offer', () => {
  const { issue, send, unit } = setup();
  const a = issue(),
    ref = a.t.turn!.id + '#sample';
  send(a.t, {
    ...speech(1),
    points: [
      {
        id: 'sample',
        text: '单一样例不能说明一般情形。',
        kind: 'finding',
        basis: '推断',
        conditions: [],
        sources: [],
        addresses: ['q1'],
      },
    ],
  });
  const b = issue();
  expect(b.packet.priorRounds[0]).toMatchObject({
    turnId: a.t.turn!.id,
    omitted: expect.any(Object),
  });
  send(b.t, {
    ...speech(2),
    replies: [
      {
        target: ref,
        disposition: 'PARTIAL',
        reason: '仅支持当前情形。',
        checks: [
          {
            requirement: 'q1',
            method: 'SCENARIO',
            probe: '令两组测量精度不同。',
            observed: '数据可比性随之改变。',
            consequence: '需要控制测量精度。',
          },
        ],
      },
    ],
  });
  const aAgain = issue(),
    peer = aAgain.packet.priorRounds.at(-1);
  const chars = Array.from(message(2));
  expect(peer.turnId).toBe(b.t.turn!.id);
  expect(peer.message).toBe(
    chars.slice(0, peer.omitted.offset).join('') + '…' + chars.slice(peer.omitted.end).join(''),
  );
  const offset = peer.omitted.offset;
  send(aAgain.t, {
    readDiscussion: { kind: 'speech', turnId: peer.turnId, view: 'message', offset },
  });
  const resumed = issue();
  expect(resumed.packet.speechPage).toMatchObject({
    turnId: peer.turnId,
    offset,
    content: chars.slice(offset, offset + 1024).join(''),
  });
  const stage = {
    kind: 'PROPOSE',
    actionKind: 'REVIEW',
    nextStep: '报告监测样例的适用范围。',
    use: '只作审阅。',
    items: [{ requirement: 'q1', refs: [ref], status: 'ANSWERED' }],
    reservations: [],
  };
  send(resumed.t, { ...speech(3), stage });
  const last = issue();
  expect(last.packet.speechPage).toBeUndefined();
  expect(last.packet.stageOffer).toMatchObject({ turnId: resumed.t.turn!.id, proposal: stage });
  expect(last.packet.priorRounds.map((r: { turnId: string }) => r.turnId)).toEqual([
    a.t.turn!.id,
    b.t.turn!.id,
    resumed.t.turn!.id,
  ]);
  send(last.t, {
    ...speech(4),
    stage: {
      kind: 'ASSESS',
      offerTurnId: resumed.t.turn!.id,
      readiness: 'READY',
      reason: '可按该范围交付。',
      reservations: [],
    },
  });
  expect(unit().dialogue!.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { stage: { state: 'READY' } },
  });
});

it('pages dense claims without dropping any mandatory counterexample or treating a missing answer as agreement', () => {
  const { issue, send, unit } = setup();
  const a = issue();
  const bare = (id: string, text: string) => ({
    id,
    text,
    kind: 'finding',
    basis: '推断',
    conditions: [],
    sources: [],
    addresses: ['q1'],
  });
  const findings = Array.from({ length: 6 }, (_, i) => ({
    ...bare('c' + i, '样例覆盖范围的第' + i + '个条件。'),
    conditions: Array.from({ length: 8 }, (_, j) => ('第' + j + '组的监测边界').repeat(50)),
  }));
  send(a.t, {
    ...speech(1),
    proposal: proposal('candidate', '提出六项待核查的测量条件。'),
    points: findings,
  });
  expect(unit().reason).toBeNull();
  const refs = findings.map((p) => a.t.turn!.id + '#' + p.id);
  const b = issue();
  expect(b.packet.claims.length).toBeLessThan(refs.length);
  const observed: string[] = b.packet.claims.map((p: { ref: string }) => p.ref);
  let turn = b,
    next = b.packet.claimPage.nextOffset;
  while (next !== null) {
    expect(next).toBe(observed.length);
    send(turn.t, { readDiscussion: { kind: 'claims', offset: next } });
    turn = issue();
    observed.push(...turn.packet.claims.map((p: { ref: string }) => p.ref));
    next = turn.packet.claimPage.nextOffset;
  }
  expect(observed).toEqual(refs);
  const challenges = refs.slice(0, 3).map((target, i) => ({
    ...bare('o' + i, '反例' + i + '有不同影响。'),
    kind: 'objection',
    target,
    challenge: {
      requirement: 'q1',
      method: 'SCENARIO',
      probe: '输入取不同边界' + i,
      observed: '有效数据的覆盖率发生变化' + i,
      consequence: '需要限定使用范围' + i,
    },
  }));
  send(turn.t, { ...speech(2), points: challenges });
  const nextA = issue(),
    pending = challenges.map((p) => turn.t.turn!.id + '#' + p.id);
  expect(nextA.packet.requiredReplies).toEqual(pending);
  expect(nextA.packet.pendingClaims.map((p: { ref: string }) => p.ref)).toEqual(pending);
  send(nextA.t, { ...speech(3), discussion: { status: 'RESOLVED', agreedRefs: [refs[0]] } });
  expect(unit().reason).toBe('REASONING_DIALOGUE_INVALID');
  expect(unit().dialogue!.outcome).toBeUndefined();
});
