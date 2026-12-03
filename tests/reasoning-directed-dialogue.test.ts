import { afterEach, expect, it } from 'vitest';
import type {
  DialogueAnswer,
  DialogueClaimCheck,
  DialogueIntent,
  DialogueSeat,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type {
  UserMessageRecord,
  WorkProposal,
  UserNextTurnResult,
} from '../packages/contracts/src/user-task.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { checkPeerClaims, replaySpeech, type ReplayPacket } from './helpers/discussion-replay.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { projectDirectedReport } from '../packages/kernel/src/directed-dialogue-report.js';
import { projectPeerSpeech } from '../packages/kernel/src/directed-dialogue-speech.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ReasoningDefaultsSchema } from '../packages/contracts/src/reasoning-dialogue.js';
import { resourcePreferences } from '../packages/kernel/src/resource-catalog-read.js';
import { setToolRuleLayer } from '../packages/kernel/src/tool-rule-state.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { declaresNativeFunction } from '../packages/kernel/src/native-dialogue-control.js';
import { nativeReportReference } from '../packages/kernel/src/native-report-receipt.js';
import { NATIVE_REPORT_DELIVERY_FUNCTION } from '../packages/kernel/src/native-report-delivery.js';
import { nativeToolProposal } from '../packages/kernel/src/native-tool-proposal.js';
import { publicAnswerForTurn } from '../packages/kernel/src/task-read-queries.js';
import { exportSessionBundle, readSessionBundle } from '../packages/kernel/src/session-bundle.js';

it('lets the main model clarify a consequential ambiguity before either seat is called', () => {
  const e = setup();
  const first = e.issue();
  expect(prompt(e, first)).toContain('固定填 relation="START" 和 affected=[]');
  expect(prompt(e, first)).not.toContain('改变交付用 REPLACE');
  send(e, first, { clarify: '你希望比较新方向，还是核对现有做法？' });
  expect(work(e)).toMatchObject({
    state: 'WAITING',
    callsAllocated: 1,
    dialogue: { discussion: { results: [] } },
  });
  expect(e.issue().turn).toBeNull();
  interrupt(e, '请核对现有做法。');
  const task = e.issue();
  expect(packet(e, task).userMessage).toBe('请核对现有做法。');
  send(e, task, { relation: 'START', intent: intent('DIAGNOSE'), affected: [] });
  expect(e.issue().turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', position: 1 });
});

type Fixture = ReturnType<typeof branchFixture>;

it('explains required point conditions once across indexes and distinguishes a malformed challenge', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'DIAGNOSE', { ...intent('DIAGNOSE'), stageGoal: 'EVALUATION' });
  const first = e.issue();
  expect(prompt(e, first)).toContain('每条都保留 conditions 数组');
  const routePoint = point('plan', '按次序检查设备', true);
  const { conditions: ignored, ...finding } = point('observation', '两个区间可能重叠');
  const answer = say('先核对区间能否并行。');
  send(e, first, { ...answer, points: [routePoint, finding] });
  const second = e.issue();
  const hint = packet(e, second).correction;
  expect(hint).toMatch(/每条 points.*route.*no_gain.*\[\]/);
  send(e, second, { ...answer, points: [finding, { ...finding, id: 'another' }] });
  expect(work(e).dialogue?.directed?.retry?.A?.sameCorrectionAttempts).toBe(2);
  const third = e.issue();
  expect(packet(e, third).correction).toBe(hint);
  send(e, third, {
    ...answer,
    points: [{ ...finding, conditions: [], challenge: { method: 'field', observed: '变化' } }],
  });
  const fourth = e.issue();
  expect(packet(e, fourth).correction).toMatch(
    /challenge.*requirement、method、probe、observed、consequence.*SCENARIO/,
  );
  expect(work(e).dialogue?.directed?.retry?.A?.sameCorrectionAttempts).toBe(1);
  send(e, fourth, { ...answer, points: [{ ...routePoint, 核查范围: '设备入场' }] });
  const fifth = e.issue();
  expect(packet(e, fifth).correction).toContain('核查范围列入 conditions 数组');
  send(e, fifth, say('先核对两个区间。', [routePoint]));
  const peer = e.issue();
  expect(peer.turn?.reasoning?.dialogue?.seat).toBe('B');
  expect(prompt(e, peer)).toContain('replies[].checks[].sources');
});

it('offers one shorter response after truncation and preserves the seat on an explicit resume', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'DIAGNOSE', { ...intent('DIAGNOSE'), stageGoal: 'EVALUATION' });
  const first = e.issue();
  e.settle(first, proposal(), 'truncated');
  const retry = e.issue();
  expect(packet(e, retry)).toMatchObject({
    lastAttempt: 'REASONING_DIALOGUE_TRUNCATED',
    correction: expect.stringContaining('最短完整对象'),
  });
  e.settle(retry, proposal(), 'truncated');
  const paused = work(e);
  expect(paused).toMatchObject({ state: 'PAUSED', reason: 'REASONING_DIALOGUE_TRUNCATED' });
  expect(paused.dialogue?.directed?.retry?.A?.attempts).toBe(2);
  expect(e.engine.userReasoningHistory({ taskId: e.taskId }).units[0]?.state).toBe('PAUSED');
  expect(paused.dialogue?.reportArtifactHash).toBeUndefined();
  expect(paused.dialogue?.directed?.retry?.A?.attempts).toBe(2);
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  e.engine.userReasoningControl({
    taskId: e.taskId,
    workUnitId: unitId,
    expectedRevision: paused.revision,
    expectedEpoch: paused.epoch,
    action: 'RESUME',
  });
  expect(e.issue().turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', position: 1 });
});

it.each([false, true])(
  'pauses a seat after repeated corrections and resumes with its accepted peer intact (alternating %s)',
  (alternating) => {
    const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
    route(e, 'DIAGNOSE', { ...intent('DIAGNOSE'), stageGoal: 'EVALUATION' });
    const opening = e.issue();
    send(e, opening, say('缺一路时先核对另一路。', [point('first', '另一路可用于核查')]));
    const attempts = alternating ? 6 : 3;
    for (let i = 1; i <= attempts; i++) {
      const turn = e.issue();
      expect(turn.turn?.reasoning?.dialogue).toMatchObject({ seat: 'B', position: 2 });
      const answer = say('待修正的答复');
      send(
        e,
        turn,
        alternating && i % 2 === 0 ? { ...answer, replies: '没有' } : { ...answer, points: '缺项' },
      );
      const unit = work(e);
      expect(unit.dialogue?.directed?.retry?.B).toMatchObject({
        attempts: i,
        sameCorrectionAttempts: alternating ? 1 : i,
      });
      expect(unit.state).toBe(i === attempts ? 'PAUSED' : 'ACTIVE');
    }
    const paused = work(e);
    expect(paused.reason).toBe('REASONING_DIALOGUE_CORRECTION_LIMIT');
    expect(paused.dialogue?.reportArtifactHash).toBeUndefined();
    expect(e.engine.userReasoningHistory({ taskId: e.taskId }).units[0]?.state).toBe('PAUSED');
    e.engine.userReasoningControl({
      taskId: e.taskId,
      workUnitId: unitId,
      expectedRevision: paused.revision,
      expectedEpoch: paused.epoch,
      action: 'RESUME',
    });
    const resumed = e.issue();
    expect(resumed.turn?.reasoning?.dialogue).toMatchObject({ seat: 'B', position: 2 });
    expect(
      packet(e, resumed).priorRounds.map((entry: { turnId: string }) => entry.turnId),
    ).toContain(opening.turn!.id);
    send(
      e,
      resumed,
      say('另一路也可能缺测，需要先检查它是否可用。', [
        point('availability', '先检查另一路的可用性。'),
      ]),
    );
    expect(work(e).state).toBe('ACTIVE');
    expect(work(e).dialogue?.directed?.retry?.B).toBeUndefined();
  },
);

it('delivers a long public critique to the next speaker and recalls its middle by Unicode offset', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'DIAGNOSE', { ...intent('DIAGNOSE'), stageGoal: 'EVALUATION' });
  const first = e.issue();
  expect(prompt(e, first)).toContain('保持你自己的思考');
  const prefix = '先独立核对。🔎'.repeat(305);
  const original =
    prefix +
    '这里是正文分页起点。' +
    '根据原表的限制。'.repeat(55) +
    '末尾反例：两套表的分母不同。';
  send(e, first, say(original, [point('metric', '比较需要统一分母')]));
  const second = e.issue();
  expect(packet(e, second).priorRounds.at(-1).message).toBe(original);
  const offset = Array.from(prefix).length;
  send(e, second, {
    readDiscussion: { kind: 'speech', turnId: first.turn!.id, view: 'message', offset },
  });
  const resumed = e.issue();
  expect(packet(e, resumed).speechPage).toMatchObject({
    offset,
    content: Array.from(original)
      .slice(offset, offset + 1024)
      .join(''),
  });
  expect(resumed.turn!.reasoning?.dialogue?.position).toBe(2);
});

it('keeps both ends of oversized peer speech within the encoded budget and marks exactly the omitted interval', () => {
  const original = '开头。' + '🔎"\\\n测'.repeat(1100) + '末尾反例。';
  const chars = Array.from(original);
  const previous = chars.slice(0, 2000).join('') + '…';
  const view = projectPeerSpeech(original, previous, 90);
  expect(Buffer.byteLength(canonicalJson(view))).toBeLessThanOrEqual(
    Buffer.byteLength(canonicalJson({ message: previous })) + 90,
  );
  expect(view.message).toMatch(/^开头。.*末尾反例。$/s);
  expect(view.omitted).toBeDefined();
  const { offset, end } = view.omitted!;
  expect(view.message).toBe(chars.slice(0, offset).join('') + '…' + chars.slice(end).join(''));
});
const fixtures: Fixture[] = [];
afterEach(() => fixtures.splice(0).forEach((e) => e.close()));
const question = '固定网络其他部分，检查融合层是否适合缺一路输入。';
const unitId = 'directed-case';
const intent = (purpose: DialogueIntent['purpose']): DialogueIntent => ({
  purpose,
  subject: '融合层',
  deliverable: '回答用户对融合层的请求',
  requirements: ['缺一路输入的处理'],
});
function setup(
  idle = false,
  options: {
    maxSteps?: number;
    totalSteps?: number;
    maximum?: number;
    policyMaximum?: number;
    dependent?: boolean;
    budget?: number;
    native?: boolean;
    question?: string;
    protocol?: 'reasoning-dialogue-v4';
  } = {},
) {
  const e = branchFixture(options.budget ?? 1600, options.native ?? false);
  fixtures.push(e);
  if (options.policyMaximum !== undefined) {
    e.engine.userReasoningPolicyConfigure({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      mode: 'MANUAL',
      dialogue: { enabled: false, maxDiscussionRounds: options.policyMaximum },
      reason: 'Set the conversation cap',
    });
  }
  e.start(e.taskId, idle ? 1 : 45);
  if (idle) e.settle(e.issue(), proposal('progress', '暂时结束'));
  const { view, run } = e.current();
  e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: unitId,
    expectedRevision: view.task.revision,
    expectedOwnerEpoch: view.task.ownerEpoch,
    expectedRunId: run!.id,
    question: options.question ?? question,
    maxCalls: options.totalSteps ?? 40,
    execution: {
      kind: 'BILATERAL_DIALOGUE',
      maxDiscussionRounds: options.maximum ?? 4,
      dependsOnResult: options.dependent ?? true,
    },
    ...(idle
      ? {
          runPolicy: {
            maxSteps: options.maxSteps ?? 45,
            ...(options.totalSteps ? { totalSteps: options.totalSteps } : {}),
          },
        }
      : {}),
  });
  // Replay the original evidence protocol against a frozen v3 unit and its issued configuration.
  if (!options.protocol) {
    const unit = work(e);
    unit.dialogue!.version = 'reasoning-dialogue-v3';
    const config = JSON.parse(e.artifacts.read(unit.configArtifactHash).toString('utf8'));
    config.dialogueVersion = unit.dialogue!.version;
    unit.configArtifactHash = e.artifacts.put(canonicalJson(config)).hash;
    e.store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
  }
  return e;
}
function work(e: Fixture) {
  return e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: unitId }).unit;
}
function prompt(e: Fixture, t: UserNextTurnResult) {
  return JSON.parse(e.artifacts.read(t.turn!.requestArtifactHash).toString('utf8')).request
    .prompt as string;
}
function packet(e: Fixture, t: UserNextTurnResult) {
  return JSON.parse(prompt(e, t).split('\n').at(-1)!);
}
function send(e: Fixture, t: UserNextTurnResult, body: unknown) {
  e.settle(t, body as WorkProposal);
}
function route(e: Fixture, purpose: DialogueIntent['purpose'], goal = intent(purpose)) {
  const t = e.issue();
  expect(
    t.turn?.reasoning?.dialogue?.routing,
    JSON.stringify([work(e).reason, t.run.reason, t.turn?.reasoning]),
  ).toBe(true);
  expect(packet(e, t).userMessage).toBe(work(e).question);
  send(e, t, { intent: goal, relation: 'START', affected: [] });
}
function point(id: string, text: string, route = false): DialogueAnswer['points'][number] {
  return {
    id,
    text,
    kind: route ? 'route' : 'finding',
    addresses: ['q1'],
    basis: '推断',
    sources: [],
    conditions: [text + '的适用条件'],
    ...(route ? { alternative: { mechanism: text, tradeoff: text + '的代价' } } : {}),
  };
}
function say(message: string, points: DialogueAnswer['points'] = []): DialogueAnswer {
  return {
    proposal: {
      version: 1,
      kind: 'candidate',
      message,
      frontier: { summary: message, nextSteps: [], unresolved: [] },
    },
    points,
    replies: [],
    followUps: [],
  };
}
const missingBoth: DialogueClaimCheck = {
  requirement: 'q1',
  method: 'SCENARIO',
  probe: '两路输入在同一采样时刻均缺失。',
  observed: '融合层没有可用的支路值。',
  consequence: '需要限定至少一路有效或提供备用输入。',
};
function completeRound(
  e: Fixture,
  count: number,
  routes: number,
  insert?: (seat: DialogueSeat, position: number, a: DialogueAnswer, packet: ReplayPacket) => void,
) {
  for (const [i, seat] of (['A', 'B', 'A', 'B'] as const).entries()) {
    const t = e.issue();
    expect(t.turn?.reasoning?.dialogue, JSON.stringify(work(e).reason)).toMatchObject({
      seat,
      position: i + 1,
    });
    const p = packet(e, t);
    const points =
      count === 1 && i === 0
        ? routes
          ? Array.from({ length: routes }, (_, n) => point('r' + n, '路线' + n, true))
          : [point('p', '原式在给定条件下成立')]
        : [];
    const a = say(`轮${count}-${i + 1}`, points);
    a.inputReplies = p.requiredInputs.map((o: { id: string }) => ({
      supplementId: o.id,
      disposition: 'ACCEPT',
      reason: '把用户给定的条件应用到原主张。',
    }));
    a.replies = p.requiredReplies.map((target: string) => ({
      target,
      disposition: 'RETAIN',
      reason: '原条件不满足此反例。',
      ...(p.pendingClaims.find((c: { ref: string }) => c.ref === target)?.challenge
        ? {
            checks: [
              {
                requirement: 'q1',
                method: 'BOUNDARY',
                probe: '保持至少一路可用并仅去掉另一输入。',
                observed: '双路同时缺失不在此输入集合。',
                consequence: '现有单路缺失的结论仍可保留。',
              },
            ],
          }
        : {}),
    }));
    const findings = p.claims.filter((c: { kind: string }) =>
      ['finding', 'route'].includes(c.kind),
    );
    if (i === 1 || i === 0) {
      if (!points.length && !a.replies.length && findings.length)
        a.replies.push({
          target: findings[0].ref,
          disposition: 'ACCEPT',
          reason: '已核对原主张。',
        });
      if (!points.length && !a.replies.length) a.points.push(point('own', '独立判断'));
    } else {
      a.discussion = {
        status: 'RESOLVED',
        agreedRefs: findings.map((f: { ref: string }) => f.ref),
      };
    }
    checkPeerClaims(p, a, (c) => ({
      requirement: 'q1',
      method: 'SCENARIO',
      probe: '屏蔽一路输入并保留另一条支路。',
      observed: '剩余支路仍有响应，输出只依赖该支路。',
      consequence: '这限定了' + c.text + '在单路缺失工况的适用范围。',
    }));
    insert?.(seat, i + 1, a, p);
    send(e, t, a);
  }
}

function continueChecking(
  seat: DialogueSeat,
  _position: number,
  answer: DialogueAnswer,
  packet: ReplayPacket,
) {
  if (!answer.discussion) return;
  answer.discussion.status = 'CONTINUE';
  answer.proposal.frontier.unresolved = ['还需核对缺一路输入时的适用条件。'];
  if (seat !== 'B') return;
  const methods = ['BOUNDARY', 'SCENARIO', 'DERIVATION'] as const;
  answer.followUps.push({
    target: answer.discussion.agreedRefs[0]!,
    requirement: 'q1',
    method: methods[packet.discussion.number - 1]!,
    clue: '一路输入可能失效',
    check: '还需核对缺一路输入时的适用条件。',
    impact: '缺失会改变原式的适用范围',
    ifConfirmed: '仅允许至少一路仍有效的输入',
    ifRefuted: '保留原条件',
    change: { ifConfirmed: 'NARROW', ifRefuted: 'KEEP' },
  });
}

it.each([1, 2, 3])(
  'delivers as soon as the issue is resolved in round %i under a higher cap',
  (n) => {
    const e = setup(false, { maximum: 6 });
    route(e, 'DIAGNOSE');
    for (let round = 1; round <= n; round++) {
      completeRound(e, round, 0, round < n ? continueChecking : undefined);
      if (round < n) expect(work(e).dialogue?.outcome).toBeUndefined();
    }
    expect(work(e).dialogue?.discussion?.results).toHaveLength(n);
    expect(work(e).dialogue?.outcome).toMatchObject({ kind: 'CONVERGED' });
    expect(e.issue().turn?.dialogueReportWorkUnitId).toBe(unitId);
  },
);

it('hands a last-speaker objection and pending check back at a one-round cap', () => {
  const e = setup(false, { maximum: 8, policyMaximum: 1 });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, (_seat, pos, a) => {
    if (pos !== 4) return;
    const target = a.discussion!.agreedRefs[0]!;
    a.points.push({
      ...point('late', '同时缺两路的反例仍未回应'),
      kind: 'objection',
      target,
      challenge: missingBoth,
    });
    a.followUps = [
      {
        target,
        requirement: 'q1',
        clue: '可能同时缺两路',
        check: '核查同时缺两路的样本',
        impact: '改变可用范围',
        method: 'SCENARIO',
        change: { ifConfirmed: 'REVISE', ifRefuted: 'KEEP' },
        ifConfirmed: '改用备用输入',
        ifRefuted: '维持原式',
      },
    ];
  });
  const u = work(e);
  expect(u.dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'ROUND_LIMIT',
      unresolved: expect.arrayContaining(['同时缺两路的反例仍未回应']),
      nextSteps: expect.arrayContaining(['核查同时缺两路的样本']),
    },
  });
  expect(u.dialogue?.discussion?.results).toHaveLength(1);
  expect(u.callsAllocated).toBe(5);
  const parent = e.issue();
  expect(parent.turn?.dialogueReportWorkUnitId).toBe(unitId);
  expect(prompt(e, parent)).toContain('同时缺两路的反例仍未回应');
  const outcome = u.dialogue!.outcome!;
  if (outcome.kind !== 'LIMITED') throw Error('Expected a partial handoff');
  const use = {
    workUnitId: unitId,
    reportArtifactHash: u.dialogue!.reportArtifactHash!,
    refs: outcome.report.accepted ?? [],
    reason: '仍要核对同时缺两路的反例',
  };
  send(e, parent, {
    ...proposal('candidate', '断言所有情况均成立。'),
    dialogueUse: { ...use, decision: 'USED' },
  });
  expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
  const retry = e.issue();
  expect(prompt(e, retry)).toContain('上一条回执与本报告不符');
  const view = () => e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: unitId });
  expect(view().deliveredAnswer).toBeUndefined();
  expect(e.current().messages.every((message) => !message.reportRequest)).toBe(true);
  send(e, retry, {
    ...proposal('candidate', '已有结论适用于缺一路输入。同时缺两路时仍待核查。'),
    dialogueUse: { ...use, decision: 'QUALIFIED' },
  });
  expect(work(e).dialogue?.deliveredTurnId).toBe(retry.turn!.id);
  const answer = e.current().messages.find((message) => message.turnId === retry.turn!.id)!;
  expect(answer.reportRequest).toEqual({
    workUnitId: unitId,
    question: u.question,
    reportArtifactHash: use.reportArtifactHash,
  });
  expect(view().deliveredAnswer).toEqual({
    kind: 'MESSAGE',
    taskId: e.taskId,
    messageId: answer.id,
    sequence: answer.sequence,
    artifactHash: answer.artifactHash,
  });
  const stored = e.store.getRecord<UserMessageRecord>('user-message', answer.id)!;
  e.store.putRecord('user-message', answer.id, { ...stored, internal: true });
  const hidden = e.current().messages.find((m) => m.id === answer.id)!;
  expect(hidden).toMatchObject({ internal: true, excerpt: '' });
  expect(hidden.reportRequest).toBeUndefined();
  expect(publicAnswerForTurn(e.store, retry.turn!)).toBeUndefined();
  expect(view().deliveredAnswer).toBeUndefined();
  expect(work(e).dialogue?.deliveredTurnId).toBe(retry.turn!.id);
  const exported = exportSessionBundle(e.store, e.artifacts, { taskId: e.taskId });
  const bundle = readSessionBundle(e.artifacts, exported.hash);
  expect(bundle.messages.some((m) => m.sequence === stored.sequence)).toBe(false);
  expect(bundle.artifacts.some((a) => a.hash === stored.artifactHash)).toBe(false);
  expect(bundle.executionSources[0]?.turns.some((t) => t.id === retry.turn!.id)).toBe(true);
  for (const change of [
    { reasoningWorkUnitId: unitId },
    { operationId: parent.turn!.operationId },
    { contractVersion: stored.contractVersion + 1 },
    { artifactHash: '0'.repeat(64) },
  ]) {
    e.store.putRecord('user-message', answer.id, { ...stored, ...change });
    expect(view().deliveredAnswer).toBeUndefined();
  }
});

it('distinguishes an exhausted call allowance from the round cap', () => {
  const e = setup(true, { maxSteps: 6, totalSteps: 6, maximum: 8 });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  expect(work(e).dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: { limitReason: 'CALL_ALLOWANCE' },
  });
  expect(e.issue().turn?.dialogueReportWorkUnitId).toBe(unitId);
});

it.each([false, true])(
  'retries a truncated report reply once and delivers the bound answer (second truncation %s)',
  (again) => {
    const e = setup(false, { native: true });
    route(e, 'DIAGNOSE');
    completeRound(e, 1, 0);
    const parent = e.issue();
    const hash = work(e).dialogue!.reportArtifactHash!;
    expect(parent.turn?.dialogueReportWorkUnitId).toBe(unitId);
    const settled = settleReportWithoutReceipt(e, parent, 'truncated');
    expect(settled.budget.spent).toBe(60);
    expect(e.current().run).toMatchObject({
      state: 'ACTIVE',
      reason: 'REASONING_REPORT_OUTPUT_RETRY',
    });
    expect(work(e).dialogue).toMatchObject({
      reportArtifactHash: hash,
      directed: { outputRetryTurnId: parent.turn!.id },
    });
    let next = e.issue();
    expect(next.turn?.runId).toBe(parent.turn!.runId);
    expect(JSON.stringify(next.execution!.request.native!.body)).toContain(
      '本报告的答复曾达到输出上限',
    );
    if (again) {
      e.settle(next, proposal('candidate', '即使有半截正文，也不能登记交付。'), 'truncated');
      expect(e.current().run).toMatchObject({
        state: 'PAUSED',
        reason: 'REASONING_REPORT_OUTPUT_LIMIT',
      });
      expect(
        e.current().messages.find((message) => message.turnId === next.turn!.id),
      ).toBeUndefined();
      expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
      expect(e.issue().turn).toBeNull();
      e.engine.userResume({
        taskId: e.taskId,
        runId: next.turn!.runId,
        expectedRevision: e.current().view.task.revision,
      });
      next = e.issue();
    }
    const outcome = work(e).dialogue!.outcome!;
    if (outcome.kind !== 'CONVERGED') throw Error('Expected completed discussion');
    send(e, next, {
      ...proposal('candidate', '给定条件下成立。'),
      dialogueUse: {
        workUnitId: unitId,
        reportArtifactHash: hash,
        decision: 'USED',
        refs: outcome.report.accepted,
        reason: '按已核查的范围作答。',
      },
    });
    expect(e.current().run?.reason).toBe('DELIVERED');
    expect(e.current().messages.filter((message) => message.turnId === next.turn!.id)).toHaveLength(
      1,
    );
    expect(work(e).dialogue?.deliveredTurnId).toBe(next.turn!.id);
    expect(
      e.engine.userReasoningHistory({ taskId: e.taskId }).units[0]?.dialogue?.report?.delivered,
    ).toBe(true);
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  },
);

it('pauses repeated receipt failures for the sealed report, including after an explicit resume', () => {
  const e = setup(false, { native: true });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0);
  const dialogue = work(e).dialogue!;
  const outcome = dialogue.outcome!;
  if (outcome.kind !== 'CONVERGED') throw Error('Expected a sealed report');
  const use = {
    workUnitId: unitId,
    reportArtifactHash: dialogue.reportArtifactHash!,
    decision: 'USED',
    refs: outcome.report.accepted,
    reason: '按报告中核查的条件作答。',
  };
  const first = e.issue();
  send(e, first, proposal('candidate', '只给正文，漏了回执。'));
  const rejectedTurns = [first.turn!.id];
  expect(e.current().run).toMatchObject({
    state: 'ACTIVE',
    reason: 'REASONING_REPORT_USE_REQUIRED',
  });
  const second = e.issue();
  expect(prompt(e, second)).toContain('上一条答复缺少 dialogueUse');
  send(e, second, {
    ...proposal('candidate', '交回正文，但指向了别的报告。'),
    dialogueUse: { ...use, reportArtifactHash: '0'.repeat(64) },
  });
  rejectedTurns.push(second.turn!.id);
  const resume = () =>
    e.engine.userResume({
      taskId: e.taskId,
      runId: first.turn!.runId,
      expectedRevision: e.current().view.task.revision,
    });
  for (const manual of [false, true]) {
    if (manual) {
      resume();
      const again = e.issue();
      expect(prompt(e, again)).toContain('上一条回执与本报告不符');
      send(e, again, proposal('candidate', '手工恢复后仍漏了回执。'));
      rejectedTurns.push(again.turn!.id);
    }
    expect(e.current().run).toMatchObject({
      state: 'PAUSED',
      reason: 'REASONING_REPORT_RECEIPT_LIMIT',
    });
    expect(work(e).dialogue?.directed?.receiptRetryTurnId).toBe(first.turn!.id);
    expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
    expect(
      e.current().messages.filter((m) => m.turnId && rejectedTurns.includes(m.turnId)),
    ).toEqual([]);
    expect(e.current().messages.every((m) => !m.reportRequest)).toBe(true);
    expect(e.issue().turn).toBeNull();
  }
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  resume();
  const repaired = e.issue();
  send(e, repaired, { ...proposal('candidate', '按核查所依据的条件作答。'), dialogueUse: use });
  expect(work(e).dialogue?.deliveredTurnId).toBe(repaired.turn!.id);
  expect(e.current().run?.reason).toBe('DELIVERED');
});

it('keeps a manual report on its original page when a later ordinary answer has the same text', () => {
  const e = setup();
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0);
  const unit = work(e);
  const outcome = unit.dialogue!.outcome!;
  if (outcome.kind !== 'CONVERGED') throw Error('Expected a completed discussion');
  const original = e.issue();
  const text = '当前条件下可以采用。';
  send(e, original, {
    ...proposal('candidate', text),
    dialogueUse: {
      workUnitId: unitId,
      reportArtifactHash: unit.dialogue!.reportArtifactHash!,
      decision: 'USED',
      refs: outcome.report.accepted,
      reason: '按双方核对的范围作答。',
    },
  });
  const answer = e.current().messages.find((m) => m.turnId === original.turn!.id)!;
  e.start(e.taskId, 21);
  for (let n = 1; n <= 20; n++) {
    e.settle(e.issue(), proposal('progress', `已核对后续条目 ${n}。`));
  }
  const later = e.issue();
  expect(later.turn!.dialogueReportWorkUnitId).toBeUndefined();
  e.settle(later, proposal('candidate', text));
  const latest = e.engine.userGet({ taskId: e.taskId, latest: true, limit: 1 })!;
  expect(latest.messages).toHaveLength(1);
  const duplicate = latest.messages[0]!;
  expect(duplicate.artifactHash).toBe(answer.artifactHash);
  expect(duplicate.id).not.toBe(answer.id);
  expect(duplicate.reportRequest).toBeUndefined();
  const previous = e.engine.userGet({
    taskId: e.taskId,
    beforeSequence: answer.sequence + 1,
    limit: 1,
  })!;
  expect(previous.turns.some((turn) => turn.id === original.turn!.id)).toBe(false);
  expect(previous.messages).toHaveLength(1);
  expect(previous.messages[0]).toMatchObject({
    id: answer.id,
    sequence: answer.sequence,
    reportRequest: {
      workUnitId: unitId,
      question: unit.question,
      reportArtifactHash: unit.dialogue!.reportArtifactHash,
    },
  });
});

it('budgets a missing receipt independently of an earlier output limit for the same report', () => {
  const e = setup(false, { native: true });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0);
  const truncated = e.issue();
  settleReportWithoutReceipt(e, truncated, 'truncated');
  const plain = e.issue();
  settleReportWithoutReceipt(e, plain, 'complete');
  expect(e.current().run).toMatchObject({
    state: 'ACTIVE',
    reason: 'REASONING_REPORT_USE_REQUIRED',
  });
  expect(work(e).dialogue?.directed).toMatchObject({
    outputRetryTurnId: truncated.turn!.id,
    receiptRetryTurnId: plain.turn!.id,
  });
  const retry = e.issue();
  expect(prompt(e, retry)).toContain('需要一个完整的 JSON 候选答复和报告回执');
  settleReportWithoutReceipt(e, retry, 'complete');
  expect(e.current().run).toMatchObject({
    state: 'PAUSED',
    reason: 'REASONING_REPORT_RECEIPT_LIMIT',
  });
  expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
  expect(
    e.current().messages.some((m) => m.turnId === plain.turn!.id || m.turnId === retry.turn!.id),
  ).toBe(false);
  expect(e.issue().turn).toBeNull();
});

const reportRetryBoundaries = [
  ['budget', 'STOPPED', 'BUDGET_EXHAUSTED'],
  ['steps', 'STOPPED', 'STEP_LIMIT'],
  ['pause', 'PAUSED', 'USER_PAUSED'],
  ['bill', 'STOPPED', 'UNKNOWN_EFFECT_OR_BILL'],
  ['ceiling', 'STOPPED', 'COST_BOUND_EXCEEDED'],
  ['source', 'STOPPED', 'REASONING_SOURCE_CHANGED'],
  ['interrupt', 'STOPPED', 'USER_INTERRUPTED'],
] as const;
it('withholds a valid native report submission if the frozen source changes before settlement', () => {
  const e = setup(false, { native: true });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0);
  const parent = e.issue();
  const wire = parent.execution!.request;
  const name = NATIVE_REPORT_DELIVERY_FUNCTION;
  expect(declaresNativeFunction(wire.native, name)).toBe(true);
  const ref = nativeReportReference(nativeCurrentPacket(wire.native!)!.packet)!;
  const answer = nativeToolProposal(
    {
      provider: 'anthropic',
      items: [],
      calls: [
        {
          id: 'old-report',
          providerId: 'old-report',
          name,
          arguments: {
            message: '按原核查结果答复。',
            dialogueUse: {
              reportRef: ref,
              decision: 'SET_ASIDE',
              refs: [],
              reason: '保留原方案。',
            },
          },
        },
      ],
    },
    wire.prompt,
    false,
    [name],
  );
  expect(answer).toMatchObject({ kind: 'candidate', dialogueUse: { workUnitId: unitId } });
  e.engine.modelRelease({
    id: crypto.randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.current().view.task.ownerEpoch,
    operationId: parent.execution!.operationId,
  });
  setToolRuleLayer(e.store, e.taskId, {
    scope: 'TASK',
    expectedRevision: 0,
    text: 'deny project.read path sample.csv',
  });
  e.finish(parent, answer!);
  expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
  expect(
    e.current().messages.find((message) => message.turnId === parent.turn!.id),
  ).toBeUndefined();
});

it.each(
  reportRetryBoundaries.flatMap((entry) =>
    (['truncated', 'complete'] as const).map((response) => [...entry, response] as const),
  ),
)(
  'preserves %s (%s / %s) on a %s report reply without a receipt',
  (boundary, state, reason, response) => {
    const e = setup(
      boundary === 'steps',
      boundary === 'steps'
        ? { maxSteps: 6, totalSteps: 6 }
        : { budget: boundary === 'budget' ? 60 : 1600 },
    );
    route(e, 'DIAGNOSE');
    completeRound(e, 1, 0);
    const parent = e.issue();
    expect(parent.turn?.dialogueReportWorkUnitId).toBe(unitId);
    settleReportWithoutReceipt(e, parent, response, boundary);
    expect(e.current().run).toMatchObject({ state, reason });
    expect(work(e).dialogue?.directed?.outputRetryTurnId).toBeUndefined();
    expect(work(e).dialogue?.directed?.receiptRetryTurnId).toBeUndefined();
    expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
    expect(
      e.current().messages.find((message) => message.turnId === parent.turn!.id),
    ).toBeUndefined();
    expect(e.issue().turn).toBeNull();
  },
);

function settleReportWithoutReceipt(
  e: Fixture,
  parent: UserNextTurnResult,
  response: 'truncated' | 'complete',
  boundary?: 'budget' | 'steps' | 'pause' | 'bill' | 'ceiling' | 'source' | 'interrupt',
) {
  const { operationId, priceProfileHash: profileHash } = parent.execution!;
  const fence = { taskId: e.taskId, ownerEpoch: e.current().view.task.ownerEpoch, operationId };
  e.engine.modelRelease({ ...fence, id: crypto.randomUUID() });
  if (boundary === 'pause')
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.current().view.task.revision });
  if (boundary === 'interrupt')
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: parent.turn!.runId,
      expectedOwnerEpoch: fence.ownerEpoch,
      action: 'INTERRUPT',
    });
  if (boundary === 'source')
    setToolRuleLayer(e.store, e.taskId, {
      scope: 'TASK',
      expectedRevision: 0,
      text: 'deny project.read path sample.csv',
    });
  const streamArtifactHash = e.artifacts.put('Model response: ' + response).hash;
  return e.engine.modelResult(
    {
      ...fence,
      ownerEpoch: e.current().view.task.ownerEpoch,
      id: crypto.randomUUID(),
      streamArtifactHash,
    },
    {
      reason: response,
      ...(response === 'complete' && {
        responseArtifactHash: e.artifacts.put('只交回正文。').hash,
      }),
      terminal: true,
      hasErrors: false,
      streamArtifactHash,
      billing:
        boundary === 'bill'
          ? {
              status: 'UNKNOWN',
              costMicroUsd: null,
              reason: 'MISSING_OR_INVALID_USAGE',
              profileHash,
            }
          : {
              status: 'KNOWN',
              costMicroUsd: 10,
              unit: 'microUSD',
              source: 'reported-usage-price-estimate',
              profileHash,
              tokens: {
                input: '1',
                output: '100',
                cachedInput: '0',
                cacheWriteShort: '0',
                cacheWriteLong: '0',
              },
              exceedsDeclaredTokenCeiling: boundary === 'ceiling',
            },
    },
  );
}

it('returns the unfinished check and protects the final answer when only one round is funded', () => {
  const e = setup(false, { maximum: 12, budget: 60 });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  expect(work(e).dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'BUDGET',
      unresolved: expect.arrayContaining(['还需核对缺一路输入时的适用条件。']),
    },
  });
  expect(e.issue().turn?.dialogueReportWorkUnitId).toBe(unitId);
});

it('does not pad a discussion when both ask for more turns without identifying any open issue', () => {
  const e = setup(false, { maximum: 12 });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, (_seat, _position, reply) => {
    if (reply.discussion) reply.discussion.status = 'CONTINUE';
  });
  expect(work(e).dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: { limitReason: 'NO_FURTHER_CHECK' },
  });
  expect(e.issue().turn?.dialogueReportWorkUnitId).toBe(unitId);
});

it('counts completed rounds across a human supplement to enforce the same topic cap', () => {
  const e = setup(false, { maximum: 2 });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  interrupt(e, '请同时考虑输入延迟。');
  send(e, e.issue(), { relation: 'SUPPLEMENT', intent: intent('DIAGNOSE'), affected: [] });
  completeRound(e, 2, 0, continueChecking);
  expect(work(e).dialogue?.discussion?.results).toHaveLength(2);
  expect(work(e).dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: { limitReason: 'ROUND_LIMIT' },
  });
  expect(e.issue().turn?.dialogueReportWorkUnitId).toBe(unitId);
});

it('can return one supported route early when both seats identify the evidence limit', () => {
  const e = setup(false, { maximum: 8 });
  route(e, 'EXPLORE');
  completeRound(e, 1, 1, (_seat, _position, a) => {
    if (!a.discussion) return;
    a.points.push({
      ...point('checked', '替代路线缺少对应工况的实测样本'),
      kind: 'no_gain',
      conditions: ['已检查获准材料中的工况记录'],
    });
    a.proposal.frontier.unresolved = ['缺少替代路线的工况记录'];
  });
  expect(work(e).dialogue?.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'NO_FURTHER_CHECK',
      unresolved: expect.arrayContaining(['缺少替代路线的工况记录']),
    },
  });
  expect(work(e).dialogue?.discussion?.results).toHaveLength(1);
});

it('migrates old saved preferences on read and keeps a previously frozen floor on replay', () => {
  const e = setup();
  e.store.putRecord('resource-preferences', 'current', {
    revision: 2,
    reasoning: { mode: 'MANUAL', minDiscussionRounds: 9 },
  });
  expect(resourcePreferences(e.store).reasoning).toEqual({
    mode: 'MANUAL',
    maxDiscussionRounds: 9,
  });
  for (const limit of [0, 51, 1.5])
    expect(
      ReasoningDefaultsSchema.safeParse({ mode: 'MANUAL', maxDiscussionRounds: limit }).success,
    ).toBe(false);
  const u = work(e),
    discussion = u.dialogue!.discussion!;
  const config = JSON.parse(e.artifacts.read(u.configArtifactHash).toString('utf8'));
  delete discussion.maximumRounds;
  discussion.minimumRounds = 4;
  u.dialogue!.version = 'reasoning-dialogue-v2';
  config.dialogueVersion = u.dialogue!.version;
  delete config.dialogueMaximumRounds;
  config.dialogueMinimumRounds = 4;
  u.configArtifactHash = e.artifacts.put(canonicalJson(config)).hash;
  e.store.putRecord('reasoning-work-unit', u.workUnitId, u);
  route(e, 'DIAGNOSE');
  for (let i = 1; i <= 4; i++) {
    completeRound(e, i, 0);
    if (i < 4) expect(work(e).dialogue?.outcome).toBeUndefined();
  }
  expect(work(e).dialogue?.outcome?.kind).toBe('CONVERGED');
});

it.each(['EXPLORE', 'DIAGNOSE'] as const)(
  'routes the same selected object through its original model and respects %s visibility',
  (purpose) => {
    const e = setup();
    route(e, purpose);
    const first = e.issue();
    send(e, first, say('A 首稿独有文本', [point('a', '待检查')]));
    const second = e.issue();
    const outgoing = prompt(e, second);
    if (purpose === 'EXPLORE') expect(outgoing).not.toContain('A 首稿独有文本');
    else expect(outgoing).toContain('A 首稿独有文本');
    send(e, second, say('B 的看法', [point('b', '另一项依据')]));
    const third = e.issue();
    expect(prompt(e, third)).toContain('B 的看法');
    const a = say('A 刚刚作出的修订', [point('a2', '改动')]);
    a.discussion = { status: 'CONTINUE', agreedRefs: [] };
    send(e, third, a);
    const fourth = e.issue();
    expect(prompt(e, fourth)).toContain('A 刚刚作出的修订');
  },
);

it.each([
  [0, 'LIMITED'],
  [1, 'LIMITED'],
  [3, 'CONVERGED'],
] as const)('judges an exploration with %i distinct routes as %s', (routes, outcome) => {
  const e = setup();
  route(e, 'EXPLORE');
  const rounds = 1;
  for (let n = 1; n <= rounds; n++) completeRound(e, n, routes);
  expect(work(e).dialogue?.discussion?.results).toHaveLength(rounds);
  expect(work(e).dialogue?.outcome?.kind).toBe(outcome);
});

it('releases an idle parent, reattaches after progress, and confirms delivery only on the grounded visible answer', () => {
  const e = setup(true);
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0);
  const u = work(e),
    report = u.dialogue!.outcome!;
  if (report.kind !== 'CONVERGED') throw Error(JSON.stringify(report));
  expect(e.current().run?.state).toBe('ACTIVE');
  const progress = e.issue();
  expect(prompt(e, progress)).toContain(u.dialogue!.reportArtifactHash);
  e.settle(progress, proposal('progress', '准备交付原问题。'));
  expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
  expect(work(e).dialogue?.directed?.receiptRetryTurnId).toBeUndefined();
  const ignored = e.issue();
  e.settle(ignored, proposal('candidate', '这个无关回复不应交付。'));
  expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
  const final = e.issue();
  expect(prompt(e, final)).toContain(u.dialogue!.reportArtifactHash);
  send(e, final, {
    ...proposal('candidate', '原式在给定条件下成立。'),
    dialogueUse: {
      workUnitId: unitId,
      reportArtifactHash: u.dialogue!.reportArtifactHash,
      decision: 'USED',
      refs: report.report.accepted,
      reason: '根据双方核对的原条件。',
    },
  });
  expect(work(e).dialogue?.deliveredTurnId).toBe(final.turn!.id);
  expect(e.current().run?.state).toBe('STOPPED');
  expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
});

function interrupt(e: Fixture, message: string) {
  const u = work(e);
  e.engine.userReasoningControl({
    taskId: e.taskId,
    workUnitId: unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    action: 'ANSWER',
    message,
  });
}

it('reconciles a retried supplement by its identity and frozen submission without applying it twice', () => {
  const e = setup();
  const original = work(e);
  const command = {
    taskId: e.taskId,
    workUnitId: unitId,
    expectedRevision: original.revision,
    expectedEpoch: original.epoch,
    action: 'ANSWER',
    message: '需要区分共同开销与每个候选的开销。',
    messageId: crypto.randomUUID(),
  };
  const first = e.engine.userReasoningControl(command).unit;
  const repeated = e.engine.userReasoningControl(command).unit;
  expect(repeated.revision).toBe(first.revision);
  expect(repeated.userMessages?.map((entry) => entry.id)).toEqual([command.messageId]);
  expect(repeated.dialogueInterventions).toHaveLength(1);
  expect(() => e.engine.userReasoningControl({ ...command, message: '不同的补充' })).toThrow(
    expect.objectContaining({ code: 'REASONING_MESSAGE_CONFLICT' }),
  );
  const current = { ...command, expectedRevision: first.revision, expectedEpoch: first.epoch };
  expect(() => e.engine.userReasoningControl(current)).toThrow(
    expect.objectContaining({ code: 'REASONING_MESSAGE_CONFLICT' }),
  );
  const second = e.engine.userReasoningControl({ ...current, messageId: crypto.randomUUID() }).unit;
  expect(second.userMessages?.map((entry) => entry.text)).toEqual([
    command.message,
    command.message,
  ]);
  expect(new Set(second.userMessages?.map((entry) => entry.id)).size).toBe(2);
});

it.each(['objection', 'revision'] as const)(
  'keeps a final-position %s open until the other seat can respond',
  (kind) => {
    const e = setup();
    route(e, 'DIAGNOSE');
    completeRound(e, 1, 0, (_seat, pos, answer) => {
      if (pos !== 4) return;
      const old = answer.discussion!.agreedRefs[0]!;
      answer.points = [
        {
          ...point('late', '补上缺失时的前提'),
          ...(kind === 'objection'
            ? ({ kind: 'objection', target: old, challenge: missingBoth } as const)
            : { supersedes: old, challenge: missingBoth }),
        },
      ];
      if (kind === 'revision') answer.discussion!.agreedRefs.push('late');
    });
    expect(work(e).state).toBe('ACTIVE');
    const opening = e.issue();
    expect(packet(e, opening).requiredReplies).toContainEqual(expect.stringMatching(/#late$/));
    completeRound(e, 2, 0, (_seat, pos, answer) => {
      if (pos === 1 && kind === 'revision') answer.replies[0]!.disposition = 'ACCEPT';
    });
    expect(work(e).dialogue?.outcome?.kind).toBe('CONVERGED');
  },
);

it.each(['SUPPLEMENT', 'CORRECTION', 'REPLACE'] as const)(
  'applies a %s to a half-finished exchange and archives interrupted speech',
  (relation) => {
    const e = setup();
    route(e, 'EXPLORE');
    completeRound(e, 1, 3, continueChecking);
    const first = e.issue();
    send(e, first, say('半轮原文', [point('partial', '尚未封存')]));
    const late = e.issue();
    e.engine.modelRelease({
      id: crypto.randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.current().view.task.ownerEpoch,
      operationId: late.turn!.operationId,
    });
    const amendment = '新材料限定了路线一的适用条件。';
    interrupt(e, amendment);
    e.finish(
      late,
      say('旧回包不应污染新轮次', [point('old', '旧内容')]) as unknown as WorkProposal,
    );
    const t = e.issue();
    expect(t.turn?.reasoning?.dialogue?.routing).toBe(true);
    const p = packet(e, t),
      ref = p.claims.find((c: { text: string }) => c.text === '路线1').ref;
    expect(prompt(e, t)).toContain('affected 只填 claims 中受影响的 ref 字符串');
    const revised = relation === 'REPLACE' ? intent('DIAGNOSE') : intent('EXPLORE');
    send(e, t, { intent: revised, relation, affected: relation === 'REPLACE' ? [] : [ref] });
    const u = work(e);
    expect(u.dialogue!.discussion!.results).toHaveLength(relation === 'REPLACE' ? 0 : 1);
    expect(u.dialogue!.directed!.topicVersion).toBe(relation === 'REPLACE' ? 2 : 1);
    expect(u.dialogueInterventions![0]!.interrupted![0]!.replies.A?.turnId).toBe(first.turn!.id);
    const next = packet(e, e.issue());
    expect(JSON.stringify(next)).not.toContain('旧回包不应污染新轮次');
    expect(next.supplements.at(-1).text).toBe(amendment);
    expect(next.claims.some((c: { ref: string }) => c.ref === ref)).toBe(relation === 'SUPPLEMENT');
    expect(next.claims.some((c: { text: string }) => c.text === '路线2')).toBe(
      relation !== 'REPLACE',
    );
    const response = say('已按新条件继续', [point('current', '新条件下的判断')]);
    response.inputReplies = next.requiredInputs.map((o: { id: string }) => ({
      supplementId: o.id,
      disposition: 'ACCEPT',
      reason: '按更新后的输入重新核对。',
    }));
    send(e, e.issue(), response);
    expect(work(e).reason).toBeNull();
    if (relation === 'REPLACE') {
      interrupt(e, '再考虑一路输入延迟的情形。');
      send(e, e.issue(), { intent: revised, relation: 'SUPPLEMENT', affected: [] });
      const speaking = e.issue();
      const supplemented = packet(e, speaking);
      expect(supplemented.requiredInputs.map((o: { id: string }) => o.id)).toEqual([
        supplemented.supplements.at(-1).id,
      ]);
      send(e, speaking, {
        ...response,
        inputReplies: [
          {
            supplementId: supplemented.supplements.at(-1).id,
            disposition: 'ACCEPT',
            reason: '时延将改变这一路输入可用的时刻。',
          },
        ],
      });
      expect(work(e).reason).toBeNull();
    }
    expect(planArtifactRetention(e.store, e.artifacts).blockers).toEqual([]);
  },
);

it('keeps the 200-step segment separate from the total grant and reserves the parent answer', () => {
  expect(() => setup(true, { maxSteps: 5, totalSteps: 5, maximum: 50, budget: 3000 })).toThrow(
    /must fit/,
  );
  const large = setup(true, { maxSteps: 6, totalSteps: 6, maximum: 50, budget: 3000 });
  expect(work(large).dialogue!.discussion!.maximumRounds).toBe(50);
  route(large, 'DIAGNOSE');
  completeRound(large, 1, 0);
  expect(large.issue().turn!.dialogueReportWorkUnitId).toBe(unitId);
  const e = setup(true, { maxSteps: 4, totalSteps: 18 });
  route(e, 'DIAGNOSE');
  for (let n = 1; n <= 4; n++) completeRound(e, n, 0, n < 4 ? continueChecking : undefined);
  const parent = e.issue();
  expect(parent.run.reasoningAllowance).toEqual({
    completedSteps: 16,
    totalSteps: 18,
    segmentSteps: 4,
  });
  expect(parent.turn!.reasoning).toBeUndefined();
  expect(parent.run.maxSteps).toBe(2);
  expect(prompt(e, parent)).toContain(work(e).dialogue!.reportArtifactHash);
});

it('gives independent main work one turn at a completed boundary, protecting the final delivery', () => {
  const e = setup(false, { dependent: false });
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  const first = e.issue();
  expect(first.turn!.duringDialogue).toBe(unitId);
  expect(prompt(e, first)).toContain(question);
  e.settle(first, proposal('candidate', '先交一个无关结果'));
  expect(e.current().messages.some((m) => m.turnId === first.turn!.id)).toBe(false);
  expect(e.current().run!.state).toBe('ACTIVE');
  completeRound(e, 2, 0, continueChecking);
  const second = e.issue();
  expect(second.turn!.duringDialogue).toBe(unitId);
  e.settle(second, proposal('progress', '独立的数据检查已完成'));
  expect(e.issue().turn!.reasoning!.dialogue!.position).toBe(1);
});

it('pauses a diagnostic question for the human without counting an unanswered turn', () => {
  const e = setup();
  route(e, 'DIAGNOSE');
  const request = say('需要用户给出缺失输入的位置');
  request.proposal.kind = 'needs_input';
  send(e, e.issue(), request);
  expect(work(e)).toMatchObject({
    state: 'WAITING',
    waitReason: 'INPUT',
    dialogue: { discussion: { results: [] } },
  });
  expect(e.issue().turn).toBeNull();
});

it('reopens independent exploration only for a new consequential check, and deduplicates a paraphrase', () => {
  const e = setup();
  route(e, 'EXPLORE');
  let original = '';
  for (let n = 1; n <= 2; n++) {
    completeRound(e, n, 3, (_seat, pos, reply) => {
      if (pos !== 4 || n > 2) return;
      original ||= reply.discussion!.agreedRefs[0]!;
      reply.followUps = [
        {
          target: original,
          requirement: 'q1',
          missingDirection: true,
          clue: '完整缺失的输入尚未比较',
          check: n === 1 ? '检验全部缺失。' : '对完全丢失输入再作检验。',
          impact: '改变部署选择',
          method: 'SCENARIO',
          change: { ifConfirmed: 'ADD_ROUTE', ifRefuted: 'KEEP' },
          ifConfirmed: '保留备用路径',
          ifRefuted: '使用原路径',
        },
      ];
    });
    if (n === 1) expect(work(e).dialogue!.rounds.at(-1)!.independent).toBe(true);
  }
  expect(work(e).dialogue!.outcome!.kind).toBe('CONVERGED');
  expect(work(e).dialogue!.exploredFocuses).toHaveLength(1);
});

it('pages published speeches seat-by-seat and rejects a guessed ID inside the blind opening', () => {
  const e = setup();
  route(e, 'EXPLORE');
  const a = e.issue();
  send(e, a, say('甲开场原文', [point('a', '甲的判断')]));
  const b = e.issue();
  send(e, b, { readDiscussion: { kind: 'speech', turnId: a.turn!.id, offset: 0 } });
  expect(work(e).reason).toBe('REASONING_DIALOGUE_INVALID');
  send(e, e.issue(), {
    ...say('试图核查尚未公开的首稿'),
    replies: [
      {
        target: a.turn!.id + '#a',
        disposition: 'ACCEPT',
        reason: '猜测的引用',
        checks: [missingBoth],
      },
    ],
  });
  expect(work(e).reason).toBe('REASONING_DIALOGUE_INVALID');
  const retry = e.issue();
  expect(prompt(e, retry)).not.toContain('甲开场原文');
  send(e, retry, say('乙的公开答复', [point('b', '乙的判断')]));
  const third = e.issue();
  send(e, third, { readDiscussion: { kind: 'speech', turnId: retry.turn!.id, offset: 0 } });
  const read = packet(e, e.issue());
  expect(read.speechPage.content).toContain('乙的公开答复');
  expect(work(e).dialogue!.discussion!.results).toHaveLength(0);
});

it('shares published speech pointers after the blind opening and keeps each seat’s notes attributable', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'EXPLORE', { ...intent('EXPLORE'), stageGoal: 'OPTIONS' });
  const a = e.issue();
  send(e, a, say('甲独立提出端点成本', [point('endcost', '开放路线核算端点成本', true)]));
  const b = e.issue();
  const blind = packet(e, b);
  expect(blind.sharedDiscussion).toBeUndefined();
  expect(blind.seatMemory).toBeUndefined();
  expect(JSON.stringify(blind)).not.toContain(a.turn!.id);
  send(e, b, say('乙独立提出闭合路线', [point('loop', '闭合路线取往返成本', true)]));
  const exchange = e.issue();
  const first = packet(e, exchange);
  expect(first.sharedDiscussion.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ seat: 'A', turnId: a.turn!.id }),
      expect.objectContaining({ seat: 'B', turnId: b.turn!.id }),
    ]),
  );
  expect(first.seatMemory?.seat).toBe('A');
  expect(JSON.stringify(first.seatMemory)).not.toContain('闭合路线取往返成本');
  send(e, exchange, { readDiscussion: { kind: 'timeline', offset: 1 } });
  const pageTurn = e.issue();
  const page = packet(e, pageTurn).sharedDiscussion;
  expect(page).toMatchObject({ offset: 1, total: 2, entries: [{ seat: 'A', turnId: a.turn!.id }] });
  send(e, pageTurn, {
    readDiscussion: { kind: 'speech', turnId: page.entries[0].turnId, view: 'message', offset: 0 },
  });
  const replayed = e.issue();
  expect(packet(e, replayed).speechPage.content).toBe('甲独立提出端点成本');
  expect(replayed.turn?.reasoning?.dialogue?.position).toBe(3);
  const reconsidered = say('对方建议在闭合的边界算例中比较。');
  reconsidered.discussion = { status: 'CONTINUE', agreedRefs: [] };
  reconsidered.replies.push({
    target: b.turn!.id + '#loop',
    disposition: 'PARTIAL',
    reason: '仅适用于闭合路线。',
  });
  send(e, replayed, reconsidered);
  const received = work(e).dialogue!.deliveredReadings;
  expect(received?.A).toContainEqual({
    kind: 'speech',
    turnId: a.turn!.id,
    view: 'message',
    codePointRanges: [[0, Array.from('甲独立提出端点成本').length]],
  });
  expect(received?.B).toBeUndefined();
  const peer = e.issue();
  expect(peer.turn?.reasoning?.dialogue?.position).toBe(4);
  expect(packet(e, peer).ownReadPages).toBeUndefined();
  expect(packet(e, peer).sharedDiscussion.entries[0]).toMatchObject({
    seat: 'A',
    replies: [{ target: b.turn!.id + '#loop', disposition: 'PARTIAL' }],
  });
});

it.each([false, true])(
  'delivers the native answer as visible text after validating its private receipt (stage protocol %s)',
  (withStage) => {
    const e = setup(true, {
      native: true,
      ...(withStage ? { protocol: 'reasoning-dialogue-v4' as const } : {}),
    });
    route(e, 'DIAGNOSE', {
      ...intent('DIAGNOSE'),
      ...(withStage ? { stageGoal: 'EVALUATION' as const } : {}),
    });
    completeRound(e, 1, 0, (_seat, pos, a, p) => {
      if (!withStage) return;
      if (pos === 3)
        a.stage = {
          kind: 'PROPOSE',
          actionKind: 'REVIEW',
          nextStep: '交回单路缺失时的评价。',
          use: '仅在至少一路有效时采用。',
          items: [{ requirement: 'q1', refs: [p.claims[0]!.ref], status: 'ANSWERED' }],
          reservations: [],
        };
      if (pos === 4)
        a.stage = {
          kind: 'ASSESS',
          offerTurnId: (p as typeof p & { stageOffer: { turnId: string } }).stageOffer.turnId,
          readiness: 'READY',
          reason: '核查覆盖单路缺失，条件已写入。',
          reservations: [],
        };
    });
    let t = e.issue();
    expect(t.turn!.dialogueReportWorkUnitId).toBe(unitId);
    const native = JSON.stringify(t.execution!.request.native!.body);
    expect(native).toContain('Only message will be shown');
    const unit = work(e),
      outcome = unit.dialogue!.outcome!;
    if (outcome.kind !== 'CONVERGED') throw Error('Expected a converged report');
    const answer = '按原条件作答。';
    if (withStage) {
      send(e, t, {
        ...proposal('candidate', answer),
        dialogueUse: {
          workUnitId: unitId,
          reportArtifactHash: unit.dialogue!.reportArtifactHash,
          decision: 'USED',
          refs: [...outcome.report.accepted, 'outside-stage'],
          reason: '接回评价。',
          stageUse: {
            offerTurnId: outcome.report.stage!.offerTurnId,
            scope: 'ACTION',
            reservationRefs: [],
          },
        },
      });
      expect(work(e).dialogue?.deliveredTurnId).toBeUndefined();
      t = e.issue();
      expect(JSON.stringify(t.execution!.request.native!.body)).toContain(
        '多选了不在 stage.proposal.items[].refs 中的观点',
      );
    }
    send(e, t, {
      ...proposal('candidate', answer),
      dialogueUse: {
        workUnitId: unitId,
        reportArtifactHash: unit.dialogue!.reportArtifactHash,
        refs: outcome.report.accepted,
        ...(withStage
          ? {
              stageUse: {
                offerTurnId: outcome.report.stage!.offerTurnId,
                scope: 'ACTION',
                reservationRefs: [],
              },
            }
          : {}),
        decision: 'USED',
        reason: '依据原条件',
      },
    });
    const visible = e.current().messages.filter((m) => m.turnId === t.turn!.id);
    expect(visible).toHaveLength(1);
    expect(e.artifacts.read(visible[0]!.artifactHash).toString('utf8')).toBe(answer);
    const long = {
      ...outcome.report,
      points: outcome.report.points.map((p) => ({ ...p, text: '对照😀'.repeat(1500) })),
    };
    const original = canonicalJson(long);
    let offset: number | null = 0;
    let recovered = '';
    do {
      const page = projectDirectedReport(long, original, offset).page!;
      recovered += page.content;
      offset = page.nextOffset;
    } while (offset !== null);
    expect(recovered).toBe(original);
  },
);

const displayQuestion = '显示值为 20.00，仅凭显示能否推出原值严格小于 20？';
const displayIntent: DialogueIntent = {
  purpose: 'DIAGNOSE',
  subject: '显示精度',
  deliverable: '判断严格不等式能否由读数推出',
  requirements: ['判断原值是否必定小于 20'],
};
const equalityCase: DialogueClaimCheck = {
  requirement: 'q1',
  method: 'BOUNDARY',
  probe: '令未舍入的原值恰好等于 20。',
  observed: '用两位小数显示仍为 20.00，而 20 < 20 为假。',
  consequence: '同一显示允许等于 20，严格小于不能从该读数推出。',
};
function displayRound(
  claim: string,
  check?: DialogueClaimCheck,
  atLast?: (answer: DialogueAnswer, ref: string) => void,
) {
  const e = setup(false, { maximum: 6, question: displayQuestion });
  route(e, 'DIAGNOSE', displayIntent);
  const opening = e.issue(),
    ref = opening.turn!.id + '#value';
  send(e, opening, say(claim, [point('value', claim)]));
  const peer = say('同意该判断。');
  peer.replies.push({
    target: ref,
    disposition: 'ACCEPT',
    reason: '接受上述结论。',
    ...(check ? { checks: [check] } : {}),
  });
  send(e, e.issue(), peer);
  for (const seat of ['A', 'B']) {
    const answer = say('认可当前版本。');
    answer.discussion = { status: 'RESOLVED', agreedRefs: [ref] };
    if (seat === 'B') atLast?.(answer, ref);
    send(e, e.issue(), answer);
  }
  return { e, ref };
}

it.each(['读数能证明原值严格小于 20。', '读数不能证明原值严格小于 20。'])(
  'returns naked consensus on "%s" to the parent with an identified evidence gap',
  (claim) => {
    const { e } = displayRound(claim);
    const u = work(e);
    expect(u.dialogue!.discussion!.results).toHaveLength(1);
    expect(u.dialogue!.outcome).toMatchObject({
      kind: 'LIMITED',
      report: {
        accepted: [],
        limitReason: 'NO_FURTHER_CHECK',
        unresolved: [expect.stringContaining(displayIntent.requirements[0]!)],
      },
    });
    const parent = e.issue();
    expect(parent.turn!.dialogueReportWorkUnitId).toBe(unitId);
    send(e, parent, {
      ...proposal('candidate', '两席认可了该说法，但没有交叉核查。'),
      dialogueUse: {
        workUnitId: unitId,
        reportArtifactHash: u.dialogue!.reportArtifactHash,
        decision: 'QUALIFIED',
        refs: [],
        reason: '只有双方表态。',
      },
    });
    expect(work(e).dialogue!.deliveredTurnId).toBe(parent.turn!.id);
  },
);

it.each(['RESOLVED', 'CONTINUE'] as const)(
  'keeps a cosmetic suggestion outside the stopping rule when a seat votes %s',
  (status) => {
    const note = '表头是否需要加粗？';
    const { e, ref } = displayRound('读数不足以确定严格不等式。', equalityCase, (answer, ref) => {
      answer.discussion!.status = status;
      answer.proposal.frontier.unresolved = [note];
      answer.points.push({ ...point('layout', note), kind: 'objection', target: ref });
      answer.followUps.push({
        target: ref,
        requirement: 'q1',
        method: 'SCENARIO',
        clue: '表头字重未定',
        check: note,
        impact: '排版可能变化',
        ifConfirmed: '加粗标题',
        ifRefuted: '保留细体',
        change: { ifConfirmed: 'KEEP', ifRefuted: 'KEEP' },
      });
    });
    expect(work(e).dialogue!.discussion!.results).toHaveLength(1);
    const outcome = work(e).dialogue!.outcome!;
    if (outcome.kind !== 'LIMITED' && outcome.kind !== 'CONVERGED') throw Error(outcome.kind);
    expect(outcome.kind).toBe(status === 'RESOLVED' ? 'CONVERGED' : 'LIMITED');
    expect(outcome.report.accepted).toEqual([ref]);
    expect(outcome.report.unresolved).not.toContain(note);
    expect(outcome.report.nextSteps).toContain(note);
    const parent = e.issue();
    expect(prompt(e, parent)).toContain(equalityCase.observed);
    const compact = projectDirectedReport(outcome.report, canonicalJson(outcome.report), 0).report;
    expect(compact.replies).toContainEqual(
      expect.objectContaining({
        target: ref,
        seat: 'B',
        checks: [equalityCase],
      }),
    );
  },
);

it.each([true, false])(
  'carries a late counterexample to the author and requires evidence for the revised version (rechecked %s)',
  (rechecked) => {
    const { e, ref } = displayRound(
      '该显示意味着原值严格小于 20。',
      undefined,
      (answer, original) => {
        answer.discussion = { status: 'CONTINUE', agreedRefs: [] };
        answer.points.push({
          ...point('equality', '等号是一个反例。'),
          kind: 'objection',
          target: original,
          challenge: equalityCase,
        });
      },
    );
    expect(work(e).dialogue!.outcome).toBeUndefined();
    const opening = e.issue(),
      pending = packet(e, opening).pendingClaims[0];
    expect(pending).toMatchObject({ target: ref, challenge: { observed: equalityCase.observed } });
    const revised = say('读数不足以推出严格小于。', [
      { ...point('fixed', '等于 20 即可产生相同显示。'), supersedes: ref },
    ]);
    revised.replies = [
      { target: pending.ref, disposition: 'ACCEPT', reason: '等号符合原题条件。' },
    ];
    send(e, opening, revised);
    const corrected = opening.turn!.id + '#fixed';
    const peer = say('已读修订。');
    peer.replies = [
      {
        target: corrected,
        disposition: 'ACCEPT',
        reason: '接受修订后的表述。',
        ...(rechecked ? { checks: [equalityCase] } : {}),
      },
    ];
    send(e, e.issue(), peer);
    for (let i = 0; i < 2; i++)
      send(e, e.issue(), {
        ...say('认可修订。'),
        discussion: { status: 'RESOLVED', agreedRefs: [corrected] },
      });
    expect(work(e).dialogue!.outcome).toMatchObject({
      kind: rechecked ? 'CONVERGED' : 'LIMITED',
      report: { accepted: rechecked ? [corrected] : [] },
    });
    expect(work(e).dialogue!.discussion!.results).toHaveLength(2);
  },
);

it('returns an assigned test that neither speaker performed, even if both subsequently declare closure', () => {
  const e = setup();
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  completeRound(e, 2, 0, (_s, _i, a) => {
    for (const r of a.replies) for (const c of r.checks ?? []) delete c.focusId;
  });
  expect(work(e).dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'NO_FURTHER_CHECK',
      accepted: [],
      unresolved: expect.arrayContaining(['还需核对缺一路输入时的适用条件。']),
    },
  });
});

it('lets a seat respond to an assumption and hand its unsupported requirement to the peer as deferred', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'DIAGNOSE', {
    ...intent('DIAGNOSE'),
    stageGoal: 'EVALUATION',
    requirements: ['核对参加数量', '核实库存状况'],
  });
  const a = e.issue();
  send(e, a, say('可逐组核对参加数量。', [point('p1', '逐组核对参加数量。', true)]));
  const b = e.issue();
  const opening = replaySpeech(packet(e, b), '参加数量有记录，库存仍待核实。');
  opening.points = [
    point('p1', '记录列出两组。'),
    { ...point('p2', '假设库存可供两组使用。'), kind: 'assumption', addresses: ['q2'] },
  ];
  send(e, b, opening);
  const first = e.issue();
  expect(first.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', position: 3 });
  expect(prompt(e, first)).toMatch(/回应 assumption.*省略 checks/);
  const p: ReplayPacket = packet(e, first);
  const finding = p.claims.find((c) => c.seat === 'B' && c.kind === 'finding')!;
  const assumption = p.claims.find((c) => c.seat === 'B' && c.kind === 'assumption')!;
  const answer = replaySpeech(p, '参加数量已核实。库存按待查事项移交。');
  if (answer.stage?.kind !== 'PROPOSE') throw Error('Expected a handoff proposal');
  answer.stage.actionKind = 'REVIEW';
  answer.stage.items[0]!.refs = [finding.ref];
  answer.stage.items.push({ requirement: 'q2', status: 'ANSWERED', refs: [assumption.ref] });
  const reply = {
    target: assumption.ref,
    disposition: 'ACCEPT' as const,
    reason: '同意列作假设。',
  };
  answer.replies.push(reply);
  const check = { ...missingBoth, requirement: 'q2', method: 'DERIVATION' as const };
  send(e, first, {
    ...answer,
    replies: [...answer.replies.slice(0, -1), { ...reply, checks: [check] }],
  });
  const second = e.issue();
  const hint = packet(e, second).correction;
  expect(hint).toContain(assumption.ref + ' 是 assumption');
  expect(hint).toMatch(/省略 checks.*finding 或 route.*DEFERRED/);
  // A text response to the assumption can be recorded, but it cannot establish q2.
  send(e, second, answer);
  const third = e.issue();
  expect(packet(e, third).correction).toMatch(/q2.*finding 或 route.*DEFERRED/);
  answer.stage.items[1] = {
    requirement: 'q2',
    status: 'DEFERRED',
    refs: [],
    reason: '还缺库存记录。',
  };
  send(e, third, answer);
  const review = e.issue();
  expect(review.turn?.reasoning?.dialogue).toMatchObject({ seat: 'B', position: 4 });
  expect(packet(e, review).stageOffer.proposal.items).toContainEqual(answer.stage.items[1]);
});

it('returns actionable corrections for an unsupported peer check and an empty answered item', () => {
  const e = setup(false, { protocol: 'reasoning-dialogue-v4' });
  route(e, 'DIAGNOSE', {
    ...intent('DIAGNOSE'),
    stageGoal: 'DECISION',
    requirements: ['确认参与数量', '区分记录范围', '核实库存'],
  });
  for (const text of ['记录中有两组参加。', '第二份名单也列出这两组。']) {
    const turn = e.issue();
    send(e, turn, replaySpeech(packet(e, turn), text));
  }
  const first = e.issue();
  expect(first.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', position: 3 });
  const answer = replaySpeech(packet(e, first), '参与数量有据，库存仍需核查。');
  if (answer.stage?.kind !== 'PROPOSE') throw Error('Expected a handoff proposal');
  for (const requirement of ['q2', 'q3'])
    answer.stage.items.push({
      requirement,
      status: 'DEFERRED',
      refs: [],
      reason: '待取得对应记录。',
    });
  const peerReply = answer.replies[0]!;
  const check = peerReply.checks![0]!;
  send(e, first, {
    ...answer,
    replies: [...answer.replies, { ...peerReply, checks: [{ ...check, requirement: 'q3' }] }],
  });
  const second = e.issue();
  expect(packet(e, second)).toMatchObject({
    lastAttempt: 'REASONING_DIALOGUE_INVALID',
    correction: expect.stringContaining(peerReply.target + ' 的 addresses 为 q1'),
  });
  // The same point can have multiple checks, submitted in one reply.
  send(e, second, { ...answer, replies: [...answer.replies, peerReply] });
  const third = e.issue();
  expect(packet(e, third).correction).toContain('每个 ref 只写一条 reply');
  send(e, third, {
    ...answer,
    stage: {
      ...answer.stage,
      items: [
        ...answer.stage.items.slice(0, 2),
        { requirement: 'q3', status: 'ANSWERED', refs: [] },
      ],
    },
  });
  const fourth = e.issue();
  expect(fourth.turn?.reasoning?.dialogue).toMatchObject({ seat: 'A', position: 3 });
  expect(packet(e, fourth).correction).toMatch(/stage\.items\.2.*ANSWERED.*DEFERRED.*reason/);
  send(e, fourth, { ...answer, points: [{ ...answer.points[0], checkedRequirements: ['q1'] }] });
  const fifth = e.issue();
  expect(packet(e, fifth).correction).toMatch(/points\.0.*checkedRequirements.*addresses.*replies/);
  send(e, fifth, answer);
  expect(e.issue().turn?.reasoning?.dialogue).toMatchObject({ seat: 'B', position: 4 });
});

it('rejects a self-check, invented source, wrong criterion and a stale focus at the issuing boundary', () => {
  const e = setup();
  route(e, 'DIAGNOSE');
  const a = e.issue(),
    ref = a.turn!.id + '#p';
  send(e, a, say('现有判断', [point('p', '待核对的原式')]));
  for (const check of [
    { ...equalityCase, method: 'SOURCE', sources: ['undisclosed-source'] },
    { ...equalityCase, requirement: 'q2' },
    { ...equalityCase, focusId: 'f'.repeat(64) },
    { ...equalityCase, observed: equalityCase.probe },
  ]) {
    send(e, e.issue(), {
      ...say('请求认可'),
      replies: [{ target: ref, disposition: 'ACCEPT', reason: '已读。', checks: [check] }],
    });
    expect(work(e).reason).toBe('REASONING_DIALOGUE_INVALID');
    expect(work(e).dialogue!.discussion!.results).toHaveLength(0);
  }
  send(e, e.issue(), say('独立判断', [point('other', '另一项依据')]));
  send(e, e.issue(), {
    ...say('试图核准自己的判断'),
    discussion: { status: 'RESOLVED', agreedRefs: [ref] },
    replies: [{ target: ref, disposition: 'ACCEPT', reason: '自己核对。', checks: [equalityCase] }],
  });
  expect(work(e).reason).toBe('REASONING_DIALOGUE_INVALID');
});

it.each([false, true])(
  'keeps independently checked modeling alternatives under their respective loss functions (both tested %s)',
  (both) => {
    const topic = '给测量序列选择代表值，列出可保留的方案与适用条件。';
    const e = setup(false, { question: topic });
    route(e, 'EXPLORE', {
      purpose: 'EXPLORE',
      subject: '代表值',
      deliverable: '给出可选估计方法',
      requirements: ['区分误差代价下的可行路线'],
    });
    const mean = e.issue(),
      meanRef = mean.turn!.id + '#mean';
    send(
      e,
      mean,
      say('按平方损失估计均值。', [
        {
          ...point('mean', '报告算术平均值', true),
          conditions: ['误差代价按平方累计'],
          alternative: { mechanism: '最小化平方损失', tradeoff: '对极端值敏感' },
        },
      ]),
    );
    const median = e.issue(),
      medianRef = median.turn!.id + '#median';
    expect(packet(e, median).claims).toEqual([]);
    send(
      e,
      median,
      say('按绝对损失估计中位数。', [
        {
          ...point('median', '报告样本中位数', true),
          conditions: ['误差代价按绝对值累计'],
          alternative: { mechanism: '最小化绝对损失', tradeoff: '对极端值的幅度不敏感' },
        },
      ]),
    );
    const agreedRefs = [meanRef, medianRef];
    const a = say('在线性误差代价下保留中位数。');
    a.discussion = { status: 'RESOLVED', agreedRefs };
    a.replies = [
      {
        target: medianRef,
        disposition: 'ACCEPT',
        reason: '比较两个估计的绝对误差。',
        checks: [
          {
            requirement: 'q1',
            method: 'SCENARIO',
            probe: '对观测 [1,1,10] 分别取 1 和 4。',
            observed: '绝对误差和分别为 9 和 12。',
            consequence: '这个异常值工况支持保留中位数路线。',
          },
        ],
      },
    ];
    send(e, e.issue(), a);
    const b = say('在平方误差代价下保留均值。');
    b.discussion = { status: 'RESOLVED', agreedRefs };
    b.replies = [
      {
        target: meanRef,
        disposition: 'ACCEPT',
        reason: '均值 4 对应平方误差最小。',
        ...(both
          ? {
              checks: [
                {
                  requirement: 'q1',
                  method: 'DERIVATION' as const,
                  probe: '展开 (a-1)²+(a-1)²+(a-10)²。',
                  observed: '平方误差和为 3(a-4)²+54，在 a=4 处最小。',
                  consequence: '平方损失下保留均值，选择取决于题目怎样计量误差。',
                },
              ],
            }
          : {}),
      },
    ];
    send(e, e.issue(), b);
    const outcome = work(e).dialogue!.outcome!;
    if (outcome.kind !== 'LIMITED' && outcome.kind !== 'CONVERGED') throw Error(outcome.kind);
    expect(outcome.kind).toBe(both ? 'CONVERGED' : 'LIMITED');
    expect(outcome.report.accepted).toEqual(both ? agreedRefs : [medianRef]);
    expect(outcome.report.discussionResults).toHaveLength(1);
    expect(prompt(e, e.issue())).toContain('绝对误差和分别为 9 和 12');
  },
);

it('continues a single-seat check that would select two distinct published alternatives', () => {
  const e = setup();
  route(e, 'EXPLORE');
  completeRound(e, 1, 3, (seat, pos, a, p) => {
    if (seat !== 'B' || pos !== 4) return;
    const routes = p.claims.filter((c) => c.kind === 'route');
    a.followUps.push({
      target: routes[0]!.ref,
      requirement: 'q1',
      method: 'SCENARIO',
      clue: '缺失输入有两种可区分的工况。',
      check: '比较同一工况下两条备选路径的输出。',
      impact: '改变备用路径选择',
      ifConfirmed: '采用第一条备用路线',
      ifRefuted: '采用第二条备用路线',
      change: {
        ifConfirmed: 'REVISE',
        ifRefuted: 'REVISE',
        confirmedRef: routes[1]!.ref,
        refutedRef: routes[2]!.ref,
      },
    });
  });
  expect(work(e).dialogue!.outcome).toBeUndefined();
  expect(packet(e, e.issue()).focus.change.confirmedRef).toBeTruthy();
  completeRound(e, 2, 3);
  expect(work(e).dialogue!.outcome?.kind).toBe('CONVERGED');
});

it('does not buy a second round to perform the same boundary check the peer just reported', () => {
  const { e, ref } = displayRound('显示允许原值等于阈值。', equalityCase, (a, target) => {
    a.followUps.push({
      target,
      requirement: 'q1',
      method: 'BOUNDARY',
      clue: equalityCase.probe,
      check: '再把相等情形代入显示规则。',
      impact: '改变严格不等式的可推导性。',
      ifConfirmed: '保留等于 20 的可能性。',
      ifRefuted: '修订严格不等式判断。',
      change: { ifConfirmed: 'KEEP', ifRefuted: 'REVISE' },
    });
  });
  expect(work(e).dialogue!.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { accepted: [ref] },
  });
  expect(work(e).dialogue!.discussion!.results).toHaveLength(1);
});

it('requires the recorded observation to identify the assigned case, even with a real focus ID', () => {
  const e = setup();
  route(e, 'DIAGNOSE');
  completeRound(e, 1, 0, continueChecking);
  const a = e.issue(),
    focus = packet(e, a).focus;
  send(e, a, {
    ...say('检查上一轮留下的工况。'),
    replies: [{ target: focus.pointRef, disposition: 'ACCEPT', reason: '沿用原主张。' }],
  });
  const b = say('提交核查。');
  b.replies.push({
    target: focus.pointRef,
    disposition: 'ACCEPT',
    reason: '根据观测判断。',
    checks: [{ ...equalityCase, method: focus.method, focusId: focus.id }],
  });
  send(e, e.issue(), b);
  expect(work(e).reason).toBe('REASONING_DIALOGUE_INVALID');
  b.replies[0]!.checks = [
    { ...missingBoth, method: focus.method, focusId: focus.id, probe: focus.check },
  ];
  send(e, e.issue(), b);
  expect(work(e).reason).toBeNull();
});

it('cannot transfer a check from one requirement to the other by endorsing a shared claim', () => {
  const e = setup(false, { question: displayQuestion });
  const goal = {
    ...displayIntent,
    requirements: [...displayIntent.requirements, '说明正好处在舍入分界时所需的规则'],
  };
  route(e, 'DIAGNOSE', goal);
  const a = e.issue(),
    ref = a.turn!.id + '#p';
  send(
    e,
    a,
    say('两个判断合并成一个观点。', [
      { ...point('p', '等号可以出现，中点按给定舍入规则处理。'), addresses: ['q1', 'q2'] },
    ]),
  );
  send(e, e.issue(), {
    ...say('只检查了等号。'),
    replies: [
      { target: ref, disposition: 'ACCEPT', reason: '同意该观点。', checks: [equalityCase] },
    ],
  });
  for (let i = 0; i < 2; i++)
    send(e, e.issue(), {
      ...say('认可原版本。'),
      discussion: { status: 'RESOLVED', agreedRefs: [ref] },
    });
  expect(work(e).dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      accepted: [],
      unresolved: expect.arrayContaining([expect.stringContaining(goal.requirements[1]!)]),
    },
  });
});
