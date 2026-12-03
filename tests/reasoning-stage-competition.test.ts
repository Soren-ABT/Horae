import { afterEach, expect, it } from 'vitest';
import type {
  DialogueAnswer,
  DialogueIntent,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { UserNextTurnResult, WorkProposal } from '../packages/contracts/src/user-task.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

type Fixture = ReturnType<typeof branchFixture>;
const fixtures: Fixture[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));

const unitId = 'screening-ablation';
const review = '仅评价蒙特卡洛筛选的独立贡献，说明目前能判断什么、下一步怎样区分。不要执行实验。';
const select = '根据现有证据，为正式部署选定唯一的筛选方法。';
const conditional = '整套流程的结果同时受筛选和后续局部搜索影响。';
const experiment = '保持候选集、评价预算、局部搜索和认证相同，只替换筛选器，比较配对实例的达标率。';
const opinionA =
  '我倾向保留蒙特卡洛筛选。它可能更有机会找到狭小可行域。已有改进来自整套流程，还无法据此量化筛选的贡献。';
const opinionB =
  '我倾向采用几何筛选。在每个实例评价预算相同时，便宜的几何规则可能留下更多局部优化机会，现有数据尚未分离这个效应。';

function create(question = review, maximumRounds = 3) {
  const f = branchFixture(1300);
  fixtures.push(f);
  const task = f.current().view.task;
  f.engine.userReasoningStart({
    taskId: task.id,
    workUnitId: unitId,
    expectedRevision: task.revision,
    expectedRunId: null,
    expectedOwnerEpoch: task.ownerEpoch,
    question,
    maxCalls: 32,
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: maximumRounds },
    runPolicy: { maxSteps: 32 },
  });
  return f;
}
function unit(f: Fixture) {
  return f.engine.userReasoningGet({ taskId: f.taskId, workUnitId: unitId }).unit;
}
function send(f: Fixture, t: UserNextTurnResult, answer: unknown) {
  expect(t.execution, unit(f).reason ?? '').toBeTruthy();
  f.settle(t, answer as WorkProposal);
}
function request(f: Fixture, t: UserNextTurnResult): string {
  return JSON.parse(f.artifacts.read(t.turn!.requestArtifactHash).toString('utf8')).request.prompt;
}
function packet(f: Fixture, t: UserNextTurnResult) {
  return JSON.parse(request(f, t).split('\n').at(-1)!);
}
function finding(id: string, text: string): DialogueAnswer['points'][number] {
  return {
    id,
    text,
    basis: '推断',
    kind: 'finding',
    conditions: ['其余环节相同'],
    sources: [],
    addresses: ['q1'],
  };
}
function speech(message: string, points: DialogueAnswer['points'] = []): DialogueAnswer {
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

function route(f: Fixture, goal: 'DECISION' | 'EXPERIMENT' = 'EXPERIMENT') {
  const t = f.issue(),
    question = unit(f).question;
  expect(packet(f, t).userMessage).toBe(question);
  const intent: DialogueIntent = {
    purpose: 'DIAGNOSE',
    subject: '混合算法的筛选环节',
    deliverable: question,
    requirements: [
      goal === 'DECISION' ? '选出唯一筛选方法' : '给出区分两种筛选器贡献的配对对照设计',
    ],
    stageGoal: goal,
  };
  send(f, t, { intent, relation: 'START', affected: [] });
  return intent;
}
function screeningRoute(id: string, mechanism: string, condition: string, tradeoff: string) {
  return {
    ...finding(id, mechanism),
    kind: 'route' as const,
    conditions: [condition],
    alternative: { mechanism, tradeoff },
  };
}
function critique(target: string, geometric: boolean): DialogueAnswer['replies'][number] {
  return {
    target,
    disposition: 'PARTIAL',
    reason: geometric
      ? '几何规则的低开销可以推导，但低开销是否换来更短移动还要测。'
      : '采样有机会探索不同位置，但混合流程没有分离这项贡献。',
    checks: [
      {
        requirement: 'q1',
        method: 'SCENARIO',
        probe: geometric
          ? '两种方法保留相同候选，局部搜索预算相同。'
          : '保持采样筛选不变，仅提高后续局部搜索预算。',
        observed: geometric ? '在该工况下最终可选位置相同。' : '改变下游搜索也能改变最终移动距离。',
        consequence: geometric
          ? '这一工况不能证明几何筛选改善移动距离。'
          : '混合流程变好不能单独归因于采样。',
      },
    ],
  };
}
function proposeExperiment(f: Fixture, checked = true) {
  const a = f.issue(),
    mc = a.turn!.id + '#sample';
  send(
    f,
    a,
    speech(opinionA, [
      screeningRoute('sample', '蒙特卡洛采样筛选', '可行候选稀疏', '样本量增加时计算开销上升'),
    ]),
  );
  const b = f.issue(),
    geo = b.turn!.id + '#geometry';
  expect(request(f, b)).toContain(opinionA);
  const bDraft = speech(opinionB, [
    screeningRoute('geometry', '按几何规则筛选', '可用几何界缩减候选', '保守的界可能保留过多候选'),
  ]);
  bDraft.replies.push(critique(mc, false));
  if (!checked)
    bDraft.replies = [
      { target: mc, disposition: 'ACCEPT', reason: '我也认同以实验区分两种方法。' },
    ];
  send(f, b, bDraft);
  const offer = f.issue(),
    offerTurnId = offer.turn!.id;
  expect(request(f, offer)).toContain(opinionB);
  const aReply = speech(
    '我的倾向没有改变。对方指出多给下游搜索预算也能改善结果，这构成一个归因反例。' + experiment,
  );
  aReply.replies.push(critique(geo, true));
  if (!checked)
    aReply.replies = [{ target: geo, disposition: 'ACCEPT', reason: '我也赞成提交这份对照方案。' }];
  const proposal = {
    kind: 'PROPOSE' as const,
    actionKind: 'EXPERIMENT' as const,
    nextStep: experiment,
    use: '允许形成实验设计，归因结论须等配对结果。',
    items: [
      {
        requirement: 'q1',
        refs: [mc, geo],
        status: 'ANSWERED' as const,
      },
    ],
    reservations: [
      { ref: mc, impact: 'LIMITS_CONCLUSION' as const, reason: conditional },
      {
        ref: geo,
        impact: 'LIMITS_CONCLUSION' as const,
        reason: '几何筛选即使快，也可能牺牲达标率。',
      },
    ],
    experiment: {
      observation: '同一实例上的认证达标率、移动距离和耗时。',
      ifFirst: '采样组在相同预算下稳定更好时，保留采样筛选。',
      ifSecond: '几何组表现相当且计算更快时，采用几何筛选。',
      inconclusive: '若配对差值不稳定，保留两种筛选并继续收集实例。',
    },
  };
  send(f, offer, { ...aReply, stage: proposal });
  return { mc, geo, offerTurnId, proposal };
}
type Offer = ReturnType<typeof proposeExperiment>;
function assess(f: Fixture, offered: Offer, patch: Partial<DialogueAnswer> = {}) {
  const t = f.issue();
  expect(packet(f, t).stageOffer).toMatchObject({
    turnId: offered.offerTurnId,
    proposal: offered.proposal,
  });
  const message =
    '我仍倾向几何筛选，但同意用固定预算的配对设计区分。我只认可设计可开展，实验尚未进行。';
  const reservations = [
    {
      ref: offered.geo,
      impact: 'LIMITS_CONCLUSION' as const,
      reason: '几何筛选即使快，也可能牺牲达标率。',
    },
  ];
  send(f, t, {
    ...speech(message),
    stage: {
      kind: 'ASSESS',
      offerTurnId: offered.offerTurnId,
      readiness: 'READY',
      reason: message,
      reservations,
    },
    ...patch,
  });
  return t.turn!.id;
}

it('requires the main conversation to specify the requested deliverable before either seat speaks', () => {
  const f = create();
  const t = f.issue();
  send(f, t, {
    relation: 'START',
    affected: [],
    intent: {
      purpose: 'DIAGNOSE',
      subject: '筛选环节',
      deliverable: review,
      requirements: ['说清证据边界'],
    },
  });
  expect(unit(f).reason).toBe('REASONING_DIALOGUE_INVALID');
  expect(unit(f).dialogue!.discussion!.results).toEqual([]);
  route(f);
  expect(f.issue().turn!.reasoning!.dialogue).toMatchObject({ position: 1, seat: 'A' });
});

it('returns an unconfirmed handoff when both seats endorse the same experimental design without cross-checking either claim', () => {
  const f = create();
  route(f);
  const offered = proposeExperiment(f, false);
  assess(f, offered);
  expect(unit(f).dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: { accepted: [], limitReason: 'NO_FURTHER_CHECK', stage: { state: 'UNCONFIRMED' } },
  });
});

it.each(['EXPERIMENT', 'DECISION'] as const)(
  'hands back the same experiment with two independent judgments against the original %s request',
  (goal) => {
    const f = create(goal === 'DECISION' ? select : review);
    route(f, goal);
    const offered = proposeExperiment(f),
      reviewTurnId = assess(f, offered);
    const u = unit(f),
      outcome = u.dialogue!.outcome!;
    if (outcome.kind !== 'LIMITED' && outcome.kind !== 'CONVERGED')
      throw Error(JSON.stringify(outcome));
    const experimentRequested = goal === 'EXPERIMENT';
    expect(u.callsAllocated).toBe(5);
    expect(outcome.kind).toBe(experimentRequested ? 'CONVERGED' : 'LIMITED');
    expect(outcome.report.accepted).toEqual([]);
    expect(outcome.report.stage).toMatchObject({
      state: experimentRequested ? 'READY' : 'CONDITIONAL',
      offerTurnId: offered.offerTurnId,
      reviewTurnId,
      proposal: offered.proposal,
      review: {
        readiness: 'READY',
        reservations: [{ ref: offered.geo, impact: 'LIMITS_CONCLUSION' }],
      },
    });
    const saved = JSON.parse(f.artifacts.read(u.dialogue!.reportArtifactHash!).toString('utf8'));
    expect(saved.stage).toEqual(outcome.report.stage);
    const parent = f.issue();
    expect(parent.turn!.dialogueReportWorkUnitId).toBe(unitId);
    expect(request(f, parent)).toContain(experiment);
    expect(request(f, parent)).toContain('几何筛选即使快，也可能牺牲达标率。');
    const text = '现有结果无法单独归因。' + experiment + ' 两席保留不同预期，下一步仅是实验设计。';
    const inherited = {
      workUnitId: unitId,
      reportArtifactHash: u.dialogue!.reportArtifactHash,
      decision: experimentRequested ? 'USED' : 'QUALIFIED',
      refs: [offered.mc, offered.geo],
      reason: '仅采用对照设计。',
      stageUse: {
        offerTurnId: offered.offerTurnId,
        scope: 'ACTION',
        reservationRefs: [offered.mc, offered.geo],
      },
    };
    send(f, parent, {
      ...proposal('candidate', '筛选的独立优势已经证实。'),
      dialogueUse: {
        ...inherited,
        decision: 'USED',
        stageUse: { ...inherited.stageUse, scope: 'CONCLUSION' },
      },
    });
    expect(unit(f).dialogue!.deliveredTurnId).toBeUndefined();
    const skipsReservation = f.issue();
    send(f, skipsReservation, {
      ...proposal('candidate', text),
      dialogueUse: {
        ...inherited,
        stageUse: { ...inherited.stageUse, reservationRefs: [offered.mc] },
      },
    });
    expect(unit(f).dialogue!.deliveredTurnId).toBeUndefined();
    const { run, view } = f.current();
    expect(run).toMatchObject({ state: 'PAUSED', reason: 'REASONING_REPORT_RECEIPT_LIMIT' });
    expect(f.issue().turn).toBeNull();
    f.engine.userResume({
      taskId: f.taskId,
      runId: run!.id,
      expectedRevision: view.task.revision,
    });
    const finalTurn = f.issue();
    send(f, finalTurn, { ...proposal('candidate', text), dialogueUse: inherited });
    expect(unit(f).dialogue!.deliveredTurnId).toBe(finalTurn.turn!.id);
    expect(f.current().toolRequests).toHaveLength(0);
    expect(f.current().run?.state).toBe('STOPPED');
  },
);

it.each([1, 3])('preserves a material last-speaker objection under a round cap of %i', (cap) => {
  const f = create(review, cap);
  route(f);
  const offered = proposeExperiment(f);
  const late = {
    ...finding('paired-budget', '两组每个实例的评价预算不同，原设计仍不能作独立归因。'),
    kind: 'objection' as const,
    target: offered.mc,
    challenge: {
      requirement: 'q1',
      method: 'SCENARIO' as const,
      probe: '蒙特卡洛组在几何预筛外另使用 100 次候选评价。',
      observed: '两组总评价次数相差 100 次，即使局部搜索次数相同。',
      consequence: '执行前必须统一两种预筛消耗的评价口径。',
    },
  };
  const last = assess(f, offered, { points: [late] });
  if (cap === 1) {
    const d = unit(f).dialogue!;
    expect(d.outcome).toMatchObject({
      kind: 'LIMITED',
      report: { limitReason: 'ROUND_LIMIT', unresolved: expect.arrayContaining([late.text]) },
    });
    if (d.outcome?.kind === 'LIMITED') expect(d.outcome.report.stage?.state).toBe('UNCONFIRMED');
    expect(f.issue().turn!.dialogueReportWorkUnitId).toBe(unitId);
  } else {
    expect(unit(f).dialogue!.outcome).toBeUndefined();
    const next = f.issue();
    expect(next.turn!.reasoning!.dialogue).toMatchObject({ seat: 'A', position: 1 });
    expect(packet(f, next).requiredReplies).toContain(last + '#paired-budget');
  }
});

it('rejects an assessment of any other offer and withholds the main handoff until the real one is reviewed', () => {
  const f = create();
  route(f);
  const offered = proposeExperiment(f);
  const wrong = f.issue();
  send(f, wrong, {
    ...speech('可以执行上述方案。'),
    stage: {
      kind: 'ASSESS',
      offerTurnId: offered.mc.split('#')[0],
      readiness: 'READY',
      reason: '所称方案不是本轮第三次发言。',
      reservations: [],
    },
  });
  expect(unit(f).reason).toBe('REASONING_DIALOGUE_INVALID');
  expect(unit(f).dialogue!.outcome).toBeUndefined();
  const reviewTurnId = assess(f, offered);
  expect(unit(f).dialogue!.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { stage: { reviewTurnId } },
  });
});

it.each(['addressed', 'rephrased'] as const)(
  'gives a new last-speaker limitation one opportunity for a reply and seals the %s result',
  (nextReview) => {
    const f = create(review, 4);
    route(f);
    const first = proposeExperiment(f);
    const hiddenCost =
      '计算几何筛选器的预处理时间尚未计入预算，不能推断两种方法在相同总耗时下的达标率。';
    const limit = {
      ref: first.geo,
      impact: 'LIMITS_CONCLUSION' as const,
      reason: hiddenCost,
    };
    const last = assess(f, first, {
      stage: {
        kind: 'ASSESS',
        offerTurnId: first.offerTurnId,
        readiness: 'READY',
        reason: '对照设计可开展，但两种筛选的预处理成本必须单列。',
        reservations: [limit],
      },
    });
    expect(unit(f).dialogue!.outcome).toBeUndefined();
    const opening = f.issue();
    const [previous] = packet(f, opening).pendingStageReservations;
    expect(previous).toMatchObject({ ...limit, reviewTurnId: last });
    send(f, opening, {
      ...speech('把一次性预处理耗时按实例摊销后，比较可以继续。'),
      replies: [critique(first.geo, true)],
    });
    send(f, f.issue(), {
      ...speech('请明确复用实例数，这会影响摊销后的耗时。'),
      replies: [critique(first.mc, false)],
    });
    const offerTurn = f.issue();
    const revised = {
      ...first.proposal,
      nextStep: experiment + ' 同时报告每个筛选器预处理前后的总耗时。',
      reservations: [
        ...first.proposal.reservations,
        {
          ...limit,
          reason: '独立报告耗时，复用次数固定后才比较摊销成本。',
          respondsTo: previous.id,
        },
      ],
    };
    send(f, offerTurn, { ...speech(revised.nextStep), stage: revised });
    const reviewTurn = f.issue(),
      latest = packet(f, reviewTurn).stageOffer;
    expect(latest).toMatchObject({ turnId: offerTurn.turn!.id, proposal: revised });
    const reservation = {
      ...limit,
      reason: '总耗时应计入每实例分摊的筛选器准备时间。',
      ...(nextReview === 'addressed' ? { respondsTo: latest.reservationIds[2] } : {}),
    };
    send(f, reviewTurn, {
      ...speech('每实例摊销成本仍限制对耗时的推断。'),
      stage: {
        kind: 'ASSESS',
        offerTurnId: latest.turnId,
        readiness: 'READY',
        reason: '复核了更新后的同预算设计。',
        reservations: [reservation],
      },
    });
    expect(unit(f).dialogue!.discussion!.results).toHaveLength(2);
    if (nextReview === 'addressed') {
      expect(unit(f).dialogue!.outcome).toMatchObject({
        kind: 'CONVERGED',
        report: { accepted: [], stage: { state: 'READY', proposal: revised } },
      });
    } else {
      expect(unit(f).dialogue!.outcome).toMatchObject({
        kind: 'LIMITED',
        report: {
          limitReason: 'NO_FURTHER_CHECK',
          stage: {
            state: 'UNCONFIRMED',
            pendingReservations: [expect.objectContaining(reservation)],
          },
        },
      });
    }
    expect(f.issue().turn!.dialogueReportWorkUnitId).toBe(unitId);
  },
);

it('reroutes human feedback arriving between the proposal and assessment before exposing any handoff', () => {
  const f = create();
  const intent = route(f);
  const offered = proposeExperiment(f);
  const u = unit(f);
  f.engine.userReasoningControl({
    taskId: f.taskId,
    workUnitId: unitId,
    expectedRevision: u.revision,
    expectedEpoch: u.epoch,
    action: 'ANSWER',
    message: '我补充一个条件，预筛消耗的评价也必须计入总预算。',
  });
  const reroute = f.issue();
  expect(packet(f, reroute).userMessage).toContain('预筛消耗');
  send(f, reroute, { relation: 'SUPPLEMENT', intent, affected: [] });
  const next = f.issue(),
    p = packet(f, next);
  expect(next.turn!.reasoning!.dialogue).toMatchObject({ seat: 'A', position: 1 });
  expect(p.stageOffer).toBeUndefined();
  expect(p.requiredInputs.length).toBeGreaterThan(0);
  expect(unit(f).dialogue!.reportArtifactHash).toBeUndefined();
  expect(
    unit(f).dialogueInterventions![0]!.interrupted!.flatMap((r) => [
      r.replies.A?.turnId,
      r.replies.B?.turnId,
    ]),
  ).toContain(offered.offerTurnId);
});

it('resumes a frozen v3 discussion under its evidence-and-agreement rules', () => {
  const f = create(),
    u = unit(f),
    state = u.dialogue!;
  state.version = 'reasoning-dialogue-v3';
  const config = JSON.parse(f.artifacts.read(u.configArtifactHash).toString('utf8'));
  config.dialogueVersion = state.version;
  u.configArtifactHash = f.artifacts.put(canonicalJson(config)).hash;
  f.store.putRecord('reasoning-work-unit', unitId, u);
  const goal = {
    purpose: 'DIAGNOSE',
    subject: '筛选环节',
    deliverable: review,
    requirements: ['说明条件'],
  };
  send(f, f.issue(), { relation: 'START', intent: goal, affected: [] });
  const a = f.issue(),
    ref = a.turn!.id + '#claim';
  send(f, a, speech(conditional, [finding('claim', conditional)]));
  const b = speech('同意。');
  b.replies.push({ target: ref, disposition: 'ACCEPT', reason: '只有表态，缺独立核查。' });
  send(f, f.issue(), b);
  for (let i = 0; i < 2; i++)
    send(f, f.issue(), {
      ...speech('都同意。'),
      discussion: { status: 'RESOLVED', agreedRefs: [ref] },
    });
  const outcome = unit(f).dialogue!.outcome;
  expect(outcome).toMatchObject({
    kind: 'LIMITED',
    report: { version: 'reasoning-dialogue-v3', accepted: [], limitReason: 'NO_FURTHER_CHECK' },
  });
  if (outcome?.kind === 'LIMITED') expect(outcome.report.stage).toBeUndefined();
});

it.each([
  'distinguishable',
  'same applicability',
  'one route',
  'same outcome',
  'no comparison',
  'frozen prior rules',
])('keeps independent openings private and tests options on a shared case (%s)', (example) => {
  const question = '列出筛选环节值得保留的方向，并说明各自在什么条件下更合适。';
  const f = create(question);
  if (example === 'frozen prior rules') {
    const prior = unit(f);
    delete prior.dialogue!.directed!.optionComparison;
    f.store.putRecord('reasoning-work-unit', unitId, prior);
  }
  send(f, f.issue(), {
    relation: 'START',
    affected: [],
    intent: {
      purpose: 'EXPLORE',
      subject: '筛选策略',
      deliverable: question,
      requirements: ['提供筛选的备选方法和各自的适用条件'],
      stageGoal: 'OPTIONS',
    },
  });
  const a = f.issue(),
    sample = a.turn!.id + '#sample';
  send(
    f,
    a,
    speech(opinionA, [
      screeningRoute('sample', '采样后保留达到阈值的候选', '可行候选稀疏', '需多次评价可行性'),
    ]),
  );
  const b = f.issue(),
    geometry = b.turn!.id + '#geometry';
  expect(request(f, b)).not.toContain(opinionA);
  send(
    f,
    b,
    speech(opinionB, [
      screeningRoute(
        'geometry',
        '用几何界排除候选',
        example === 'same applicability' ? '可行候选稀疏' : '可建立廉价的紧几何界',
        '边界松时保留候选过多',
      ),
    ]),
  );
  const third = f.issue();
  expect(request(f, third)).toContain(opinionB);
  const refs = example === 'one route' ? [sample] : [sample, geometry];
  const hasComparison =
    refs.length === 2 && example !== 'no comparison' && example !== 'frozen prior rules';
  const sampleEffect = '抽样可能漏掉未被抽中的可行候选。';
  const ready = ['distinguishable', 'same applicability', 'frozen prior rules'].includes(example);
  const result = {
    kind: 'PROPOSE',
    actionKind: 'COMPARE',
    nextStep: '以可行域稀疏程度和几何界的区分力呈现路线。',
    use: '给作者保留竞争方向，可根据实际候选集再选。',
    items: [{ requirement: 'q1', refs, status: 'ANSWERED' }],
    ...(hasComparison
      ? {
          comparison: {
            requirement: 'q1',
            scenario: '只有一个候选可行；几何界恰好排除全部不可行候选。',
            routes: [
              { ref: sample, implication: sampleEffect },
              {
                ref: geometry,
                implication:
                  example === 'same outcome' ? sampleEffect : '几何筛选保留唯一可行候选。',
              },
            ],
          },
        }
      : {}),
    reservations: [],
  };
  send(f, third, {
    ...speech('保留两种方法的适用条件，我仍倾向采样。'),
    replies: [critique(geometry, true)],
    stage: result,
  });
  const fourth = f.issue();
  expect(request(f, fourth)).toContain(opinionA);
  send(f, fourth, {
    ...speech('按可行域特征分列两种做法，我仍倾向几何界。'),
    replies: [critique(sample, false)],
    stage: {
      kind: 'ASSESS',
      offerTurnId: third.turn!.id,
      readiness: 'READY',
      reason: '用户要求列出方向，选优需要更多运行证据。',
      reservations: [],
    },
  });
  expect(unit(f).dialogue!.outcome).toMatchObject({
    kind: ready ? 'CONVERGED' : 'LIMITED',
    report: {
      accepted: [],
      stage: {
        state: ready ? 'READY' : 'UNCONFIRMED',
        proposal: { actionKind: 'COMPARE', items: [{ refs }] },
      },
    },
  });
});

it('delivers a critique of one claim with the disagreement intact when the user asked only for evaluation', () => {
  const question = '仅评价“混合算法提速说明蒙特卡洛筛选有独立贡献”这句话，请保留你自己的判断。';
  const f = create(question);
  send(f, f.issue(), {
    relation: 'START',
    affected: [],
    intent: {
      purpose: 'DIAGNOSE',
      subject: '对提速的归因',
      deliverable: question,
      requirements: ['明确这句归因的证据边界'],
      stageGoal: 'EVALUATION',
    },
  });
  const a = f.issue(),
    ref = a.turn!.id + '#attribution';
  send(
    f,
    a,
    speech(opinionA, [
      finding('attribution', '整套混合算法的表观提速可以作为保留采样筛选的初步理由。'),
    ]),
  );
  const b = speech(opinionB);
  b.replies = [critique(ref, false)];
  send(f, f.issue(), b);
  const third = f.issue(),
    summary = '认可整体提速的观测，保留各自对采样的工程判断，论文中应限定归因。';
  expect(request(f, third)).toContain('nextStep 的文字会直接显示给用户');
  expect(request(f, third)).not.toContain('nextStep:"直接写给用户');
  expect(request(f, third)).toContain(
    '系统分配的要求编号写在 items[].requirement。原题的变量、型号和引文照原样保留',
  );
  const offer = {
    kind: 'PROPOSE',
    actionKind: 'REVIEW',
    nextStep: '向主会话交回因果主张的适用边界。',
    use: summary,
    items: [{ requirement: 'q1', refs: [ref], status: 'ANSWERED' }],
    reservations: [{ ref, impact: 'LIMITS_CONCLUSION', reason: conditional }],
  };
  send(f, third, { ...speech('我的工程偏好不变，但现有观测不足以报告独立增益。'), stage: offer });
  const last = f.issue();
  expect(packet(f, last).stageOffer.proposal.actionKind).toBe('REVIEW');
  send(f, last, {
    ...speech('我认为几何方法仍值得优先考虑，认可把归因的证据边界交给作者。'),
    stage: {
      kind: 'ASSESS',
      offerTurnId: third.turn!.id,
      readiness: 'READY',
      reason: '审阅已回答证据与工程偏好之间的区别。',
      reservations: [],
    },
  });
  expect(unit(f).dialogue!.outcome).toMatchObject({
    kind: 'CONVERGED',
    report: { accepted: [], stage: { state: 'READY', proposal: { actionKind: 'REVIEW' } } },
  });
  const parent = f.issue(),
    u = unit(f);
  send(f, parent, {
    ...proposal('candidate', summary),
    dialogueUse: {
      workUnitId: unitId,
      reportArtifactHash: u.dialogue!.reportArtifactHash,
      decision: 'USED',
      refs: [ref],
      reason: '交付因果主张的评议。',
      stageUse: { offerTurnId: third.turn!.id, scope: 'ACTION', reservationRefs: [ref] },
    },
  });
  expect(unit(f).dialogue!.deliveredTurnId).toBe(parent.turn!.id);
  expect(f.current().toolRequests).toHaveLength(0);
});

it.each([false, true])(
  'hands back a checked finding and a separate evidence gap (candidate for the gap %s)',
  (hasCandidate) => {
    const question = '评价整体提速能否归因于筛选，并核对第二批实验的改进幅度。';
    const f = create(question);
    const missing = '第二批只有总耗时，缺少同预算消融，无法估计单独改进幅度。';
    send(f, f.issue(), {
      relation: 'START',
      affected: [],
      intent: {
        purpose: 'DIAGNOSE',
        stageGoal: 'EVALUATION',
        subject: '筛选效果',
        deliverable: question,
        requirements: ['解释整体提速的归因边界', '核对第二批改进幅度'],
      },
    });
    const first = f.issue();
    const ref = first.turn!.id + '#pipeline';
    const estimate = first.turn!.id + '#estimate';
    send(
      f,
      first,
      speech(opinionA, [
        finding('pipeline', '当前只有整套流程的结果。'),
        ...(hasCandidate
          ? [{ ...finding('estimate', '假设第二批筛选也带来了增益。'), addresses: ['q2'] }]
          : []),
      ]),
    );
    const incomplete: DialogueAnswer['replies'][number] = {
      target: estimate,
      disposition: 'DEFER',
      reason: missing,
      checks: [
        {
          requirement: 'q2',
          method: 'SCENARIO',
          probe: '固定筛选器，仅缩短下游用时。',
          observed: '总耗时仍能下降。',
          consequence: '两个机制可以产生相同观测。',
        },
      ],
    };
    send(f, f.issue(), {
      ...speech('对照整体归因的边界，同时保留第二项。'),
      replies: [critique(ref, false), ...(hasCandidate ? [incomplete] : [])],
    });
    const offer = f.issue();
    send(f, offer, {
      ...speech('先交付可以使用的评价，并注明第二项的缺口。'),
      stage: {
        kind: 'PROPOSE',
        actionKind: 'REVIEW',
        nextStep: '把已能评价的归因边界交给作者。',
        use: '整套流程的提速只能说明整套流程的表现。',
        items: [
          { requirement: 'q1', status: 'ANSWERED', refs: [ref] },
          {
            requirement: 'q2',
            status: 'DEFERRED',
            refs: hasCandidate ? [estimate] : [],
            reason: missing,
          },
        ],
        reservations: [],
      },
    });
    send(f, f.issue(), {
      ...speech('评价已可交回，第二项需要新增材料。'),
      stage: {
        kind: 'ASSESS',
        offerTurnId: offer.turn!.id,
        readiness: 'READY',
        reason: missing,
        reservations: [],
      },
    });
    const u = unit(f);
    const outcome = u.dialogue!.outcome;
    expect(outcome).toMatchObject({
      kind: 'LIMITED',
      report: { stage: { state: 'CONDITIONAL' }, accepted: [] },
    });
    if (outcome?.kind !== 'LIMITED') throw Error('Missing limited handoff');
    expect(outcome.report.unresolved).toContain('核对第二批改进幅度 · ' + missing);
    if (hasCandidate)
      expect(outcome.report.replies).toContainEqual(expect.objectContaining(incomplete));
    expect(u.dialogue!.discussion!.results).toHaveLength(1);
    const parent = f.issue();
    send(f, parent, {
      ...proposal('candidate', '本次可以评价整体提速的归因边界。' + missing),
      dialogueUse: {
        workUnitId: unitId,
        reportArtifactHash: u.dialogue!.reportArtifactHash,
        decision: 'QUALIFIED',
        refs: hasCandidate ? [ref, estimate] : [ref],
        reason: '按第二批材料的缺口限定评价。',
        stageUse: {
          offerTurnId: offer.turn!.id,
          scope: 'ACTION',
          reservationRefs: [],
          deferredRequirements: ['q2'],
        },
      },
    });
    expect(unit(f).dialogue!.deliveredTurnId).toBe(parent.turn!.id);
  },
);
