import type { UserReasoningView } from '../../packages/contracts/src/reasoning-assist.js';
import type {
  DialogueReceipt,
  DialogueReport,
} from '../../packages/contracts/src/reasoning-dialogue.js';

const hash = 'a'.repeat(64);
export const sidebarReportHash = 'b'.repeat(64);
export const sidebarPendingArgument = 'A 的首份批评在本轮收齐前应隐藏。';
export const sidebarDraftDetail = '先用小规模实例求出整体最优值，再用它检验分解方案的最优性差距。';
export const sidebarSupplement = '补充一个约束：M03 同一时段只允许一项作业。';
export const sidebarRevisedArgument = '将 M03 作为单台机器约束，再分解车间内排程。';
export const sidebarStateNames = [
  'active',
  'report',
  'waiting',
  'verification',
  'stale',
  'supplemented',
] as const;
export type SidebarFixtureState = (typeof sidebarStateNames)[number];

function receipt(seat: 'A' | 'B', round: number, message: string): DialogueReceipt {
  const turnId = `${seat}-${round}`;
  return {
    seat,
    turnId,
    operationId: turnId,
    artifactHash: hash,
    answer: {
      proposal: {
        version: 1,
        kind: 'candidate',
        message,
        frontier: { summary: message, nextSteps: [], unresolved: [] },
      },
      points: [
        {
          id: 'p1',
          kind: 'finding',
          text: message,
          basis: '推断',
          sources: ['资源表 / M03'],
          conditions: ['固定共享设备时段'],
        },
      ],
      followUps: [],
      replies: [],
    },
  };
}

export function reasoningSidebarFixture(state: SidebarFixtureState): UserReasoningView {
  const question = '共享设备 M03 的两个车间能否分别排程？哪些建模路线值得保留？';
  const a = receipt('A', 0, '保留整数规划，作为小规模算例的参照。');
  a.answer.proposal.message = sidebarDraftDetail;
  const b = receipt('B', 0, '如果先协调共享设备时段，可分别求可行解。');
  const report: DialogueReport = {
    version: 'reasoning-dialogue-v1',
    purpose: 'EXPLORE',
    question,
    decisions: [
      { seat: 'A', turnId: 'A-2', summary: '先确认设备互斥，再比较求解路线。' },
      { seat: 'B', turnId: 'B-2', summary: '分车间求解支持条件可行性。' },
    ],
    points: [
      {
        ...b.answer.points[0]!,
        ref: 'B-2#p1',
        seat: 'B',
        turnId: 'B-2',
        artifactHash: hash,
        status: 'CURRENT',
        text: '设备时段固定后可以分别寻找可行排程。',
      },
      {
        ...a.answer.points[0]!,
        ref: 'A-0#p1',
        seat: 'A',
        turnId: 'A-0',
        artifactHash: hash,
        status: 'UNREVIEWED',
      },
    ],
    replies: [],
    snapshots: [],
    unresolved: ['当前材料还无法判定整体最优。'],
    nextSteps: ['对照资源表，核对其他跨车间约束。'],
  };
  const model = (name: string) => ({ modelBinding: { model: name } });
  const firstRound = { round: 0, generation: 0, phase: 'DRAFT' as const, replies: { A: a, B: b } };
  if (state === 'supplemented') {
    const resumed = reasoningSidebarFixture('active');
    const supplement = {
      id: 'supplement-1',
      artifactHash: 'c'.repeat(64),
      text: sidebarSupplement,
    };
    resumed.unit.epoch++;
    resumed.unit.revision++;
    resumed.unit.callsAllocated = 4;
    resumed.unit.userMessages = [supplement];
    resumed.unit.dialogueInterventions = [{ supplementId: supplement.id, rounds: [firstRound] }];
    resumed.unit.dialogue!.rounds[0] = {
      ...firstRound,
      replies: {
        A: receipt('A', 3, sidebarRevisedArgument),
        B: receipt('B', 3, '可以先统一分配设备时段，再比较分车间求解与整体求解。'),
      },
    };
    return resumed;
  }
  const returned = state === 'report' || state === 'stale';
  const finishedRounds = returned || state === 'verification' || state === 'waiting';
  return {
    unit: {
      taskId: 'sidebar-task',
      workUnitId: 'discussion',
      question,
      origin: 'AUTO',
      epoch: 1,
      revision: 3,
      state:
        state === 'report'
          ? 'RETURNED'
          : state === 'stale'
            ? 'STALE'
            : state === 'waiting'
              ? 'WAITING'
              : 'ACTIVE',
      waitReason: state === 'waiting' ? 'INPUT' : null,
      reason: state === 'stale' ? 'SOURCE_CHANGED' : null,
      configArtifactHash: hash,
      callsAllocated: returned ? 6 : 3,
      maxCalls: 8,
      frontier: { summary: sidebarPendingArgument, nextSteps: [], unresolved: [] },
      dialogue: {
        version: 'reasoning-dialogue-v1',
        purpose: 'EXPLORE',
        dependsOnResult: true,
        slots: { A: model('DeepSeek Reasoner'), B: model('Claude Sonnet') },
        generation: finishedRounds ? 2 : 1,
        round: finishedRounds ? 2 : 1,
        phase: finishedRounds ? 'RESPOND' : 'CRITIQUE',
        exploredFocuses: [],
        pendingFocuses: [],
        rounds: [
          firstRound,
          {
            round: 1,
            generation: 1,
            phase: 'CRITIQUE',
            replies: {
              A: receipt('A', 1, sidebarPendingArgument),
              ...(finishedRounds ? { B: receipt('B', 1, '需要检验 M03 的共享约束。') } : {}),
            },
          },
          ...(finishedRounds
            ? [
                {
                  round: 2,
                  generation: 2,
                  phase: 'RESPOND',
                  replies: {
                    A: receipt('A', 2, '先验证共享设备时段不重叠。'),
                    B: receipt('B', 2, '只能支持条件可行性。'),
                  },
                },
              ]
            : []),
        ],
        ...(returned
          ? {
              outcome: { kind: 'CONVERGED', report },
              reportArtifactHash: sidebarReportHash,
              deliveredTurnId: 'main-turn',
            }
          : {}),
        ...(state === 'waiting'
          ? { outcome: { kind: 'NEEDS_INPUT', reason: '还缺 M03 的设备时间表。' } }
          : {}),
        ...(state === 'verification'
          ? {
              outcome: { kind: 'CONVERGED', report },
              verification: {
                slot: model('Independent reviewer'),
                question: '能从资源表验证设备互斥吗？',
                sources: [],
              },
            }
          : {}),
      },
    },
    view: { task: { budgetUnit: 'microUSD' } },
    run: { state: 'ACTIVE' },
    usage: { spent: 24, reserved: 8, unknown: 0 },
    activeOperations: state === 'active' ? [{ status: 'DISPATCHED' }] : [],
    stages: [],
    autoAdvisory: null,
    handoffs: [],
    adoptions: [],
    allowedActions: {
      answer: state === 'waiting' || state === 'active',
      pause: state === 'active',
      resume: false,
      cancel: !returned,
      check: false,
      handoff: false,
      adopt: false,
    },
  } as unknown as UserReasoningView;
}
