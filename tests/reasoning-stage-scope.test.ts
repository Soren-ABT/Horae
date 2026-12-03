import { afterEach, expect, it } from 'vitest';
import type {
  DialogueAnswer,
  DialogueIntent,
  DialogueStageReport,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));

function speech(message: string, patch: Partial<DialogueAnswer> = {}): DialogueAnswer {
  return {
    proposal: {
      version: 1,
      kind: 'candidate',
      message,
      frontier: { summary: message, unresolved: [], nextSteps: [] },
    },
    replies: [],
    points: [],
    followUps: [],
    ...patch,
  };
}

function complete(
  goal: NonNullable<DialogueIntent['stageGoal']>,
  action: DialogueStageReport['proposal']['actionKind'],
  aside?: 'LATER' | 'BLOCKS_ACTION',
) {
  const f = branchFixture(900);
  fixtures.push(f);
  const { task } = f.current().view;
  const unitId = 'goal-boundary';
  const question = {
    EVALUATION: '仅评价误差的解释，不改模型或执行实验。',
    DECISION: '确定应当报告哪一种误差解释。',
    OPTIONS: '列出仍然可行的解释。',
    EXPERIMENT: '设计可以区分误差来源的实验。',
  }[goal];
  f.engine.userReasoningStart({
    taskId: task.id,
    workUnitId: unitId,
    expectedRevision: task.revision,
    expectedOwnerEpoch: task.ownerEpoch,
    expectedRunId: null,
    question,
    maxCalls: 24,
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 4 },
    runPolicy: { maxSteps: 24 },
  });
  const send = (body: unknown) => {
    const turn = f.issue();
    expect(turn.turn).toBeTruthy();
    f.settle(turn, body as WorkProposal);
    return turn.turn!.id;
  };
  send({
    relation: 'START',
    affected: [],
    intent: {
      purpose: 'DIAGNOSE',
      stageGoal: goal,
      subject: '误差来源',
      deliverable: question,
      requirements: ['误差来源与数据的关系'],
    },
  });
  const first = send(
    speech('需要区分训练与测试样本是否独立。', {
      points: [
        {
          id: 'origin',
          kind: 'finding',
          basis: '推断',
          addresses: ['q1'],
          conditions: ['同一实体可有多行记录'],
          sources: [],
          text: '按行拆分可能让同一实体进入两个集合。',
        },
      ],
    }),
  );
  const ref = first + '#origin';
  const second = send(
    speech('同一实体跨集合会改变对泛化误差的解释。表头样式另行处理。', {
      points: [
        {
          id: 'layout',
          kind: 'assumption',
          basis: '设想',
          addresses: ['q1'],
          conditions: [],
          sources: [],
          text: '表中列名可以采用粗体。',
        },
      ],
      replies: [
        {
          target: ref,
          disposition: 'ACCEPT',
          reason: '一个实体跨集即可构成反例。',
          checks: [
            {
              requirement: 'q1',
              method: 'SCENARIO',
              probe: '令实体甲的两行被拆到不同集合。',
              observed: '训练、测试同时含甲。',
              consequence: '不能由该拆分评估新实体误差。',
            },
          ],
        },
      ],
    }),
  );
  const offerTurnId = send(
    speech('交回当前交付。', {
      stage: {
        kind: 'PROPOSE',
        actionKind: action,
        nextStep:
          action === 'APPLY'
            ? '改用按实体拆分。'
            : action === 'EXPERIMENT'
              ? '设计按行与按实体拆分的对照。'
              : '交回评议及解释边界。',
        use: '用于解释现有误差。',
        items: [{ requirement: 'q1', refs: [ref], status: 'ANSWERED' }],
        reservations: [],
        ...(action === 'EXPERIMENT'
          ? {
              experiment: {
                observation: '新实体上的预测误差。',
                ifFirst: '明显增大则检查泄漏。',
                ifSecond: '保持稳定则保留现有解释。',
                inconclusive: '误差不稳定时扩大测试样本。',
              },
            }
          : {}),
      },
    }),
  );
  const offer = f.store.getRecord<{ requestArtifactHash: string }>('user-turn', offerTurnId)!;
  const request = JSON.parse(f.artifacts.read(offer.requestArtifactHash).toString('utf8')).request;
  const exampleAction = {
    EVALUATION: 'REVIEW',
    DECISION: 'APPLY',
    OPTIONS: 'COMPARE',
    EXPERIMENT: 'EXPERIMENT',
  }[goal];
  expect(request.prompt).toContain(`kind:"PROPOSE",actionKind:"${exampleAction}",nextStep:`);
  send(
    speech('我独立检验了这项交付。', {
      stage: {
        kind: 'ASSESS',
        offerTurnId,
        readiness: aside === 'BLOCKS_ACTION' ? 'BLOCKED' : 'READY',
        reason: '技术评议与表格排版可以分开。',
        reservations: aside
          ? [{ ref: second + '#layout', impact: aside, reason: '还需讨论表头是否加粗。' }]
          : [],
      },
    }),
  );
  const unit = f.engine.userReasoningGet({ taskId: task.id, workUnitId: unitId }).unit;
  expect(unit.dialogue!.discussion!.results).toHaveLength(1);
  expect(f.current().toolRequests).toHaveLength(0);
  return unit.dialogue!.outcome;
}

it.each([
  ['EVALUATION', 'APPLY'],
  ['EVALUATION', 'EXPERIMENT'],
  ['EXPERIMENT', 'APPLY'],
  ['OPTIONS', 'EXPERIMENT'],
  ['DECISION', 'REVIEW'],
] as const)('does not promote a bilateral %s-to-%s switch to a usable action', (goal, action) => {
  expect(complete(goal, action)).toMatchObject({
    kind: 'LIMITED',
    report: { stage: { state: 'UNCONFIRMED' } },
  });
});

it('can hand back a single-hypothesis experiment to inform a pending decision', () => {
  expect(complete('DECISION', 'EXPERIMENT')).toMatchObject({
    kind: 'LIMITED',
    report: { stage: { state: 'CONDITIONAL' } },
  });
  expect(complete('EXPERIMENT', 'EXPERIMENT')).toMatchObject({
    kind: 'CONVERGED',
    report: { stage: { state: 'READY' } },
  });
});

it.each(['LATER', 'BLOCKS_ACTION'] as const)(
  'gives a late, unconnected layout reservation no further round (%s)',
  (impact) => {
    expect(complete('EVALUATION', 'REVIEW', impact)).toMatchObject({
      kind: impact === 'LATER' ? 'CONVERGED' : 'LIMITED',
      report: {
        stage: {
          state: impact === 'LATER' ? 'READY' : 'UNCONFIRMED',
          review: { reservations: [{ impact }] },
        },
      },
    });
  },
);
