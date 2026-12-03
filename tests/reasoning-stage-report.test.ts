import { createElement } from 'react';
import { createHash } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ReasoningDetails } from '../apps/desktop/src/renderer/reasoning-ui.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { DialogueStageReport } from '../packages/contracts/src/reasoning-dialogue.js';
import {
  DialogueReportContextFieldsSchema,
  DialogueReportPageSchema,
  DialogueReportSchema,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { projectDirectedReport } from '../packages/kernel/src/directed-dialogue-report.js';
import {
  dialogueUseProblem,
  validDialogueUse,
} from '../packages/kernel/src/reasoning-dialogue-reports.js';
import { reportReplyProblems } from '../packages/kernel/src/reasoning-dialogue-prompts.js';
import { SourceSchema } from '../packages/kernel/src/context-source-schema.js';
import { nativePacketReplyInstructions } from '../packages/kernel/src/native-reply-instructions.js';
import {
  nativeReportAdvertisement,
  nativeReportReference,
  nativeReviewReceiptProblem,
  normalizeNativeReportReceipt,
} from '../packages/kernel/src/native-report-receipt.js';
import type { ProviderRequest } from '../packages/providers/src/types.js';
import { buildInstructionTemplate } from '../packages/kernel/src/root-instructions.js';
import { reasoningSidebarFixture, sidebarReportHash } from './fixtures/reasoning-sidebar.js';

function fixture(state: DialogueStageReport['state'] = 'READY') {
  const view = reasoningSidebarFixture('report'),
    dialogue = view.unit.dialogue!;
  if (dialogue.outcome?.kind !== 'CONVERGED') throw Error('Missing fixture report');
  const report = dialogue.outcome.report;
  const [left, right] = report.points;
  const refs = [left!.ref, right!.ref];
  const offer: DialogueStageReport['proposal'] = {
    kind: 'PROPOSE',
    actionKind: 'EXPERIMENT',
    nextStep: '在同一组设备时间窗下比较两条排程路线。',
    use: '仅用于构建可比的实验。',
    items: [{ requirement: 'q1', refs, status: state === 'CONDITIONAL' ? 'DEFERRED' : 'ANSWERED' }],
    reservations: [{ ref: left!.ref, impact: 'LIMITS_CONCLUSION', reason: '缺少全局最优的基准。' }],
    experiment: {
      observation: '记录目标差距和不可行率。',
      ifFirst: '只保留可行的第一条路线。',
      ifSecond: '只保留可行的第二条路线。',
      inconclusive: '两条均可行时保留两条。',
    },
  };
  const stage: DialogueStageReport = {
    state,
    offerTurnId: 'A-2',
    reviewTurnId: 'B-2',
    proposal: offer,
    review: {
      kind: 'ASSESS',
      offerTurnId: 'A-2',
      readiness: state === 'UNCONFIRMED' ? 'BLOCKED' : 'READY',
      reason: '测试的意义取决于资源时段相同。',
      reservations: [],
    },
  };
  report.version = dialogue.version = 'reasoning-dialogue-v4';
  report.intent = {
    purpose: 'EXPLORE',
    stageGoal: 'EXPERIMENT',
    subject: '比较路线',
    deliverable: '定义实验',
    requirements: ['可区分路线的实验条件'],
  };
  report.completion = state === 'READY' ? 'CONVERGED' : 'LIMITED';
  report.stage = stage;
  report.accepted = [];
  report.points.forEach((p) => {
    p.status = 'UNREVIEWED';
    p.addresses = ['q1'];
  });
  dialogue.outcome = { kind: report.completion, report };
  const use: NonNullable<WorkProposal['dialogueUse']> = {
    workUnitId: view.unit.workUnitId,
    reportArtifactHash: sidebarReportHash,
    decision: state === 'READY' ? 'USED' : 'QUALIFIED',
    refs,
    reason: '按所列时段对照。',
    stageUse: { offerTurnId: stage.offerTurnId, scope: 'ACTION', reservationRefs: [left!.ref] },
  };
  const canUse = (receipt: typeof use) =>
    validDialogueUse(view.unit, {
      version: 1,
      kind: 'candidate',
      message: '在相同时段下设计对照实验。',
      dialogueUse: receipt,
      frontier: { summary: '实验设计', nextSteps: [], unresolved: [] },
    });
  return { view, report, stage, refs, use, canUse };
}

it('explains malformed READY evaluation receipts only for a complete original bound to this request', () => {
  const { report, stage, use } = fixture();
  report.intent!.stageGoal = 'EVALUATION';
  stage.proposal.actionKind = 'REVIEW';
  const identity = { workUnitId: use.workUnitId, reportArtifactHash: use.reportArtifactHash };
  const packet = { dialogueReports: [{ ...identity, report }] };
  const reportRef = nativeReportReference(packet)!;
  const request: ProviderRequest = {
    prompt: '',
    maxOutputTokens: 512,
    native: {
      provider: 'anthropic',
      body: {
        system: nativeReportAdvertisement(reportRef),
        messages: [{ role: 'user', content: JSON.stringify(packet) }],
      },
    },
  };
  const stageUse = { offerTurnId: stage.offerTurnId, scope: 'CONCLUSION', reservationRefs: [] };
  const receipt = {
    reportRef,
    decision: 'USED',
    refs: use.refs,
    stageUse,
    reason: '采用已核对的评价。',
  };
  const body = {
    message: '账面差额是 12 张。',
    frontier: { summary: '已评价', nextSteps: [], unresolved: [] },
  };
  const incomplete = JSON.stringify({ ...body, dialogueUse: { ...receipt, valueMentions: [] } });
  const full = { version: 1, kind: 'candidate', ...body, dialogueUse: receipt };
  const feedback = (text: string) => nativeReviewReceiptProblem(request, text, report, identity);
  expect(feedback(incomplete)).toBe('readyReviewEnvelope');
  expect(normalizeNativeReportReceipt(request, incomplete)).toBe(incomplete);
  expect(feedback(JSON.stringify(full))).toBe('readyReviewScope');
  expect(
    feedback(JSON.stringify({ ...full, dialogueUse: { ...identity, decision: 'USED', stageUse } })),
  ).toBe('readyReviewScope');
  expect(feedback(incomplete + ' trailing text')).toBeUndefined();
  expect(feedback(incomplete.replace(reportRef, 'R-ffffffffffff'))).toBeUndefined();
  expect(
    nativeReviewReceiptProblem(request, incomplete, report, { ...identity, workUnitId: 'another' }),
  ).toBeUndefined();
  expect(
    nativeReviewReceiptProblem({ ...request, native: undefined }, incomplete, report, identity),
  ).toBeUndefined();
  for (const body of [
    { system: nativeReportAdvertisement(reportRef), messages: [] },
    { system: '', messages: [{ role: 'user', content: JSON.stringify(packet) }] },
    {
      system: nativeReportAdvertisement(reportRef),
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            dialogueReports: [{ ...identity, workUnitId: 'other-unit', report }],
          }),
        },
      ],
    },
  ]) {
    expect(
      nativeReviewReceiptProblem(
        { ...request, native: { provider: 'anthropic', body } },
        incomplete,
        report,
        identity,
      ),
    ).toBeUndefined();
  }
  const aside = JSON.stringify({
    ...full,
    dialogueUse: { reportRef, decision: 'SET_ASIDE', refs: [], reason: '搁置。' },
  });
  expect(feedback(aside)).toBeUndefined();
  expect(JSON.parse(normalizeNativeReportReceipt(request, aside)).dialogueUse).toMatchObject(
    identity,
  );
  expect(
    feedback(
      JSON.stringify({
        ...full,
        dialogueUse: { ...receipt, stageUse: { ...stageUse, scope: 'ACTION' } },
      }),
    ),
  ).toBeUndefined();
  stage.proposal.items[0]!.resultRef = use.refs[0]!;
  expect(feedback(incomplete)).toBe('readyReviewEnvelopeWithValues');
  const field = SourceSchema.shape.dialogueReports.unwrap().element.shape.previousReplyProblem;
  for (const hint of [
    reportReplyProblems.readyReviewScope,
    reportReplyProblems.readyReviewEnvelope,
    reportReplyProblems.readyReviewEnvelopeWithValues,
  ])
    expect(field.parse(hint)).toBe(hint);
});

it.each(['ACTION', 'CONCLUSION'] as const)(
  'diagnoses extra accepted refs and missing numeric excerpts together for %s',
  (scope) => {
    const { view, report, stage, use, refs } = fixture();
    report.intent!.stageGoal = 'DECISION';
    stage.proposal.actionKind = 'APPLY';
    delete stage.proposal.experiment;
    stage.proposal.reservations = [];
    const extra = { ...report.points[0]!, ref: 'A-2#extra' };
    report.points.push(extra);
    report.accepted = [...refs, extra.ref];
    report.points[0]!.result = { value: '12', unit: '张' };
    stage.proposal.items[0]!.resultRef = refs[0];
    const message = '账面差额是 12 张。';
    const base = {
      ...use,
      stageUse: { offerTurnId: stage.offerTurnId, scope, reservationRefs: [] },
    };
    const candidate = (dialogueUse: typeof use): WorkProposal => ({
      version: 1,
      kind: 'candidate',
      message,
      dialogueUse,
      frontier: { summary: message, nextSteps: [], unresolved: [] },
    });
    const numeric = { ...base.stageUse, valueMentions: [{ requirement: 'q1', excerpt: message }] };
    const wrongRefs = { ...base, refs: report.accepted };
    const cases = [
      [wrongRefs, reportReplyProblems.outsideStageRefsAndValues],
      [{ ...wrongRefs, stageUse: numeric }, reportReplyProblems.outsideStageRefs],
      [base, reportReplyProblems.valueMentions],
      [
        {
          ...base,
          stageUse: { ...numeric, valueMentions: [{ requirement: 'q1', excerpt: '13 张' }] },
        },
        reportReplyProblems.valueMentions,
      ],
      [
        { ...base, refs: [refs[1]!], stageUse: numeric },
        scope === 'ACTION' ? reportReplyProblems.actionRefs : reportReplyProblems.conclusionRefs,
      ],
      [
        { ...base, refs: [refs[1]!] },
        scope === 'ACTION'
          ? reportReplyProblems.actionRefsAndValues
          : reportReplyProblems.conclusionRefsAndValues,
      ],
      [{ ...wrongRefs, workUnitId: 'different' }, reportReplyProblems.mismatchedReceipt],
    ] as const;
    const feedbackField =
      SourceSchema.shape.dialogueReports.unwrap().element.shape.previousReplyProblem;
    for (const [receipt, expected] of cases) {
      expect(validDialogueUse(view.unit, candidate(receipt))).toBe(false);
      expect(dialogueUseProblem(view.unit, candidate(receipt))).toBe(expected);
      expect(feedbackField.parse(expected)).toBe(expected);
    }
    expect(feedbackField.safeParse('model-supplied text').success).toBe(false);
    expect(validDialogueUse(view.unit, candidate({ ...base, stageUse: numeric }))).toBe(true);
    expect(
      dialogueUseProblem(view.unit, candidate({ ...base, stageUse: numeric })),
    ).toBeUndefined();
  },
);

it('offers only eligible unresolved point IDs from a complete sealed report and leaves the choice to the parent', () => {
  const { view, report, stage, refs, use, canUse } = fixture('UNCONFIRMED');
  const addPoint = (ref: string, status: (typeof report.points)[number]['status']) => {
    report.points.push({ ...report.points[0]!, ref, status });
    return ref;
  };
  const reserved = addPoint('old#reservation', 'UNREVIEWED');
  const open = addPoint('new#open', 'UNRESOLVED');
  const outside = addPoint('new#accepted', 'CURRENT');
  report.accepted = [outside];
  stage.pendingReservations = [
    {
      id: 'review#r',
      ref: reserved,
      impact: 'BLOCKS_ACTION',
      reason: 'local fixture',
      reviewTurnId: 'review',
    },
  ];
  stage.proposal.items.push({
    requirement: 'q2',
    status: 'DEFERRED',
    refs: [],
    reason: 'local fixture',
  });
  const hash = () => createHash('sha256').update(canonicalJson(report)).digest('hex');
  const packet = () => ({ workUnitId: view.unit.workUnitId, reportArtifactHash: hash(), report });
  const instructions = buildInstructionTemplate({
    mode: 'general',
    tools: [],
    dialogueReports: true,
  }).text;
  const render = (...reports: unknown[]) =>
    nativePacketReplyInstructions(instructions, { dialogueReports: reports }, true, true);
  const guidance = render(packet());
  const choices = JSON.parse(
    guidance
      .split('\n')
      .find((line) => line.startsWith('{"offerTurnId":') && line.includes('"eligibleRefs":'))!,
  );
  expect(choices).toEqual({
    offerTurnId: stage.offerTurnId,
    eligibleRefs: [...refs, reserved, open],
    deferredItems: [{ requirement: 'q2', refs: [] }],
    reservationRefsWhenCited: [refs[0], reserved],
  });
  const example = JSON.parse(
    guidance.split('\n').find((line) => line.startsWith('{"version":1,"kind":"candidate"'))!,
  );
  expect(example.dialogueUse.refs).toEqual([]);
  expect(example.dialogueUse.stageUse).toEqual({
    offerTurnId: stage.offerTurnId,
    scope: 'UNRESOLVED',
    reservationRefs: [],
  });
  expect(guidance).toContain('完全搁置选 SET_ASIDE');
  const receipt = (
    selected: string[],
    reservationRefs: string[],
    deferredRequirements?: string[],
  ) => ({
    ...use,
    decision: 'QUALIFIED' as const,
    refs: selected,
    stageUse: {
      offerTurnId: stage.offerTurnId,
      scope: 'UNRESOLVED' as const,
      reservationRefs,
      deferredRequirements,
    },
  });
  for (const ref of choices.eligibleRefs)
    expect(
      canUse(
        receipt(
          [ref],
          choices.reservationRefsWhenCited.filter((r: string) => r === ref),
        ),
      ),
    ).toBe(true);
  expect(canUse(receipt([outside], []))).toBe(false);
  expect(canUse(receipt([reserved], []))).toBe(false);
  expect(canUse(receipt([], [], ['q2']))).toBe(true);
  expect(canUse({ ...use, decision: 'SET_ASIDE', refs: [], stageUse: undefined })).toBe(true);
  for (const alternate of [
    [{ ...packet(), reportArtifactHash: '0'.repeat(64) }],
    [{ ...packet(), page: { nextOffset: 0 } }],
    [packet(), packet()],
  ])
    expect(render(...alternate)).not.toContain('"eligibleRefs":');
  const original = report.points[0]!.text;
  report.points[0]!.text = original.repeat(Math.ceil(17000 / original.length));
  expect(render(packet())).not.toContain('"eligibleRefs":');
  report.points[0]!.text = original;
  stage.proposal.items[0]!.refs.push(addPoint('bad#id\nunsafe', 'UNREVIEWED'));
  expect(render(packet())).not.toContain('"eligibleRefs":');
});

it('can adopt a bounded experiment despite scientific disagreement, with an exact reviewed action receipt', () => {
  const { use, canUse, refs } = fixture();
  expect(canUse(use)).toBe(true);
  expect(canUse({ ...use, stageUse: { ...use.stageUse!, scope: 'CONCLUSION' } })).toBe(false);
  expect(canUse({ ...use, stageUse: { ...use.stageUse!, offerTurnId: 'old-turn' } })).toBe(false);
  expect(canUse({ ...use, stageUse: { ...use.stageUse!, reservationRefs: [] } })).toBe(false);
  expect(canUse({ ...use, refs: [refs[0]!] })).toBe(false);
  const unbound = { ...use };
  delete unbound.stageUse;
  expect(canUse(unbound)).toBe(false);
});

it('retains named missing requirements through the report, visible handoff and receipt', () => {
  const { report, stage, use, canUse } = fixture('CONDITIONAL');
  const absent = {
    requirement: 'q2',
    status: 'DEFERRED' as const,
    refs: [],
    reason: '尚无第二批测量。',
  };
  report.intent!.requirements.push('第二批是否复现');
  stage.proposal.items.push(absent);
  expect(DialogueReportSchema.safeParse(report).success).toBe(true);
  expect(canUse(use)).toBe(false);
  const conditions = { ...use.stageUse!, deferredRequirements: ['q2'] };
  expect(canUse({ ...use, stageUse: conditions })).toBe(true);
  expect(canUse({ ...use, refs: [], stageUse: { ...conditions, scope: 'UNRESOLVED' } })).toBe(true);
  for (const ids of [['q3'], ['q2', 'q2']])
    expect(canUse({ ...use, stageUse: { ...conditions, deferredRequirements: ids } })).toBe(false);
  stage.proposal.items[1] = { ...absent, reason: undefined };
  expect(DialogueReportSchema.safeParse(report).success).toBe(false);
  stage.proposal.items[1] = { ...absent, status: 'ANSWERED' };
  expect(DialogueReportSchema.safeParse(report).success).toBe(false);
});

it('requires qualifications for a conditional action and preserves open blockers for an unconfirmed action', () => {
  const conditional = fixture('CONDITIONAL');
  expect(conditional.canUse(conditional.use)).toBe(true);
  expect(conditional.canUse({ ...conditional.use, decision: 'USED' })).toBe(false);
  const blocked = fixture('UNCONFIRMED');
  blocked.stage.pendingReservations = [
    {
      id: 'earlier-review#reservation-1',
      ref: blocked.refs[1]!,
      impact: 'BLOCKS_ACTION',
      reason: '第二车间的日历未纳入时段。',
      reviewTurnId: 'earlier-review',
    },
  ];
  expect(blocked.canUse(blocked.use)).toBe(false);
  const open: NonNullable<WorkProposal['dialogueUse']> = {
    ...blocked.use,
    stageUse: { ...blocked.use.stageUse!, scope: 'UNRESOLVED' },
  };
  expect(blocked.canUse(open)).toBe(false);
  expect(blocked.canUse({ ...open, refs: [blocked.refs[0]!] })).toBe(true);
  open.stageUse!.reservationRefs = blocked.refs;
  expect(blocked.canUse(open)).toBe(true);
});

it('keeps a large unresolved history out of each page while surfacing action blockers', () => {
  const { report, stage, refs } = fixture('UNCONFIRMED');
  stage.pendingReservations = Array.from({ length: 800 }, (_, n) => ({
    id: 'review-' + n + '#reservation-1',
    reviewTurnId: 'review-' + n,
    ref: refs[n % 2]!,
    reason: '未核查的时段'.repeat(30) + n,
    impact: n === 799 ? 'BLOCKS_ACTION' : 'LIMITS_CONCLUSION',
  }));
  const original = canonicalJson(report);
  for (const offset of [undefined, 0]) {
    const projected = projectDirectedReport(report, original, offset);
    expect(projected.report.stage?.pendingReservations).toHaveLength(12);
    expect(projected.report.stage?.pendingReservations?.[0]?.id).toBe('review-799#reservation-1');
    expect(projected.report.unresolved.join(' ')).toContain('788');
    expect(projected.page?.total).toBe(original.length);
  }
  expect(report.stage?.pendingReservations).toHaveLength(800);
});

it('indexes oversized terms in the exact artifact without offering the parent an incomplete adoptable stage', () => {
  const { report, stage, use, canUse } = fixture('UNCONFIRMED');
  stage.unreadOffer = { seen: 200, total: 9000 };
  stage.proposal.nextStep = '全局流程原件😀'.repeat(96);
  stage.proposal.use = '限制在工况β。'.repeat(100);
  const reservation = stage.proposal.reservations[0]!;
  const limits = Array.from({ length: 16 }, (_, n) => ({
    ...reservation,
    reason: '跨工况检验与权重边界。'.repeat(42) + n,
  }));
  stage.proposal.reservations = limits;
  stage.review!.reservations = limits;
  stage.pendingReservations = [{ ...limits[0]!, id: 'old#reservation-1', reviewTurnId: 'old' }];
  const original = canonicalJson(report);
  const projected = projectDirectedReport(report, original);
  expect(Buffer.byteLength(original)).toBeGreaterThan(32 * 1024);
  expect(Buffer.byteLength(JSON.stringify(projected.report))).toBeLessThan(16 * 1024);
  expect(projected.report.stage).toBeUndefined();
  const index = DialogueReportPageSchema.parse(projected.page).stageIndex!;
  DialogueReportSchema.parse(projected.report);
  expect(index).toMatchObject({ state: 'UNCONFIRMED', unreadOffer: stage.unreadOffer });
  for (const [offset, value] of [
    [index.stage, stage],
    [index.proposal, stage.proposal],
    [index.review!, stage.review],
    [index.pendingReservations!, stage.pendingReservations],
  ] as const) {
    const page = projectDirectedReport(report, original, offset).page!;
    expect(page.content).toBe(original.slice(offset, offset + page.content.length));
    expect(page.content.startsWith(canonicalJson(value).slice(0, 100))).toBe(true);
  }
  expect(canUse(use)).toBe(false);
});

it('accepts a one-seat directory only as a limited pointer to an interrupted, sealed offer', () => {
  const { report, stage, canUse, use } = fixture('UNCONFIRMED');
  delete stage.review;
  delete stage.reviewTurnId;
  stage.readRequestTurnId = 'read-B';
  stage.unreadOffer = { seen: 25, total: 500 };
  stage.proposal.nextStep = '重新检查现有数据的工况。'.repeat(75);
  stage.proposal.use = '新工况的适用范围待测。'.repeat(75);
  stage.proposal.reservations = Array.from({ length: 16 }, (_, i) => ({
    ...stage.proposal.reservations[0]!,
    reason: '区分可重复测量和因果结论。'.repeat(40) + i,
  }));
  report.decisions = [{ seat: 'A', turnId: stage.offerTurnId, summary: '提案待读。' }];
  const raw = DialogueReportSchema.parse(report);
  const projected = projectDirectedReport(raw, canonicalJson(raw));
  expect(projected.report.stage).toBeUndefined();
  expect(DialogueReportSchema.safeParse(projected.report).success).toBe(false);
  expect(DialogueReportContextFieldsSchema.safeParse(projected).success).toBe(true);
  const index = projected.page!.stageIndex!;
  expect(index.interruptedRead).toEqual({
    offerTurnId: stage.offerTurnId,
    readRequestTurnId: 'read-B',
  });
  const withIndex = (changed: object) => ({
    ...projected,
    page: { ...projected.page, stageIndex: { ...index, ...changed } },
  });
  for (const altered of [
    { report: projected.report },
    withIndex({ state: 'READY' }),
    withIndex({ interruptedRead: undefined }),
    withIndex({ interruptedRead: { offerTurnId: 'other', readRequestTurnId: 'read-B' } }),
    { ...projected, report: { ...projected.report, completion: 'CONVERGED' } },
    {
      ...projected,
      report: {
        ...projected.report,
        decisions: [
          ...projected.report.decisions,
          { seat: 'B', turnId: 'read-B', summary: '假称读完并接受。' },
        ],
      },
    },
    { ...projected, report: { ...projected.report, accepted: ['invented-ref'] } },
  ])
    expect(DialogueReportContextFieldsSchema.safeParse(altered).success).toBe(false);
  expect(canUse(use)).toBe(false);
  expect(canUse({ ...use, stageUse: { ...use.stageUse!, scope: 'CONCLUSION' } })).toBe(false);
});

it('only adopts a conclusion for an evidenced decision within the requested scope', () => {
  const { report, stage, use, refs, canUse } = fixture();
  report.accepted = refs;
  report.purpose = 'DIAGNOSE';
  const final = { ...use, stageUse: { ...use.stageUse!, scope: 'CONCLUSION' as const } };
  expect(canUse(final)).toBe(false);
  report.intent!.stageGoal = 'DECISION';
  stage.proposal.actionKind = 'APPLY';
  delete stage.proposal.experiment;
  expect(canUse(final)).toBe(false);
  expect(canUse({ ...final, decision: 'QUALIFIED' })).toBe(true);
  report.accepted = [];
  expect(canUse({ ...final, decision: 'QUALIFIED' })).toBe(false);
});

it('projects exact action, boundary, and the peer’s partial check without turning either route into an accepted finding', () => {
  const { report, stage, refs } = fixture();
  report.replies = [
    {
      seat: 'A',
      target: refs[1]!,
      turnId: 'A-2',
      artifactHash: 'f'.repeat(64),
      disposition: 'PARTIAL',
      reason: '分解仅支持特定工况。',
      checks: [
        {
          requirement: 'q1',
          method: 'SCENARIO',
          probe: '只留一台共享设备。',
          observed: '局部分解的占用时段可能重叠。',
          consequence: '必须对照互斥时段。',
        },
      ],
    },
  ];
  report.points[0]!.text = '建模细节😀'.repeat(1500);
  const original = canonicalJson(report),
    projected = projectDirectedReport(report, original);
  expect(projected.page?.nextOffset).toBe(0);
  expect(projected.report.stage).toEqual(stage);
  expect(projected.report.accepted).toEqual([]);
  expect(projected.report.replies).toEqual(report.replies);
  let content = '',
    offset: number | null = 0;
  while (offset !== null) {
    const page = projectDirectedReport(report, original, offset).page!;
    content += page.content;
    offset = page.nextOffset;
  }
  expect(content).toBe(original);
});

it.each([
  ['READY', '可推进'],
  ['CONDITIONAL', '有条件推进'],
  ['UNCONFIRMED', '下一步待确认'],
] as const)(
  'shows the actual action and completion boundary for %s in the sidebar',
  (state, label) => {
    const { view, stage } = fixture(state);
    const html = renderToStaticMarkup(
      createElement(ReasoningDetails, {
        data: view,
        busy: false,
        onArtifact() {},
        onMutate() {},
      }),
    );
    expect(html).toContain(label);
    expect(html).toContain(stage.proposal.nextStep);
    expect(html).toContain(stage.proposal.use);
    expect(html).toContain('保留意见');
    expect(html).not.toContain('已收敛');
    expect(html).not.toContain('共同结论');
  },
);

it('presents the accepted numeric finding for a single review and preserves literal variables and qualified proposals', () => {
  const { view, report, stage } = fixture();
  const point = report.points[0]!;
  report.intent = {
    ...report.intent!,
    stageGoal: 'EVALUATION',
    subject: '泵 q1 的流量',
    requirements: ['核对流量'],
    numericRequirements: ['q1'],
  };
  report.unresolved = [];
  report.accepted = [point.ref];
  point.result = { value: '17', unit: 'L/min' };
  point.status = 'CURRENT';
  stage.proposal.actionKind = 'REVIEW';
  delete stage.proposal.experiment;
  stage.proposal.nextStep = '交付 q1 的核对结果：原表称“泵 q1”。';
  stage.proposal.reservations = [];
  stage.review!.reservations = [];
  report.stage!.proposal.items[0]!.resultRef = point.ref;
  const lead = () =>
    renderToStaticMarkup(
      createElement(ReasoningDetails, { data: view, busy: false, onArtifact() {}, onMutate() {} }),
    )
      .split('rd-report-lead')[1]!
      .split('</section>')[0]!;
  const original = canonicalJson(report);
  const text = lead();
  expect(text).toContain('泵 q1 的流量：17 L/min');
  expect(text).toContain('提案原文');
  expect(text).not.toContain('交付 q1');
  expect(canonicalJson(report)).toEqual(original);
  point.result = { value: '0' };
  expect(lead()).toContain('泵 q1 的流量：0</p>');
  point.result = { value: '-3.25', unit: 'L/min' };
  expect(lead()).toContain('泵 q1 的流量：-3.25 L/min');
  stage.review!.readiness = 'BLOCKED';
  expect(lead()).toContain(stage.proposal.nextStep);
  stage.review!.readiness = 'READY';
  report.unresolved.push('尚需确定型号 q1 是否换泵。');
  expect(lead()).toContain(stage.proposal.nextStep);
  report.unresolved = [];
  report.accepted = [];
  expect(lead()).toContain(stage.proposal.nextStep);
});

it('shows both competing mechanisms and their tradeoffs even when no route has been accepted', () => {
  const { view, report, stage } = fixture();
  report.intent!.stageGoal = 'OPTIONS';
  stage.proposal.actionKind = 'COMPARE';
  delete stage.proposal.experiment;
  report.points[0]!.alternative = {
    mechanism: '共享设备串行占用',
    tradeoff: '减少冲突，增加排队时间。',
  };
  report.points[1]!.alternative = {
    mechanism: '分区独立占用',
    tradeoff: '提高并发，需要互不共享的容量。',
  };
  const html = renderToStaticMarkup(
    createElement(ReasoningDetails, {
      data: view,
      busy: false,
      onArtifact() {},
      onMutate() {},
    }),
  );
  expect(html).toContain('候选路线');
  for (const point of report.points.slice(0, 2)) {
    expect(html).toContain(point.alternative!.mechanism);
    expect(html).toContain(point.alternative!.tradeoff);
  }
  expect(html).not.toContain('共同结论');
});
