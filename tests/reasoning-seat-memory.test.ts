import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  DirectedDialogueVersion,
  type DialogueAnswer,
  type DialogueReceipt,
  type DialogueRound,
} from '../packages/contracts/src/reasoning-dialogue.js';
import { projectSeatMemory } from '../packages/kernel/src/directed-dialogue-seat-memory.js';
import { createBilateralDialogueState } from '../packages/kernel/src/reasoning-dialogue.js';
import { reasoningSidebarFixture } from './fixtures/reasoning-sidebar.js';
import { branchFixture } from './helpers/backend-branches.js';
import { replayRouting, replaySpeech } from './helpers/discussion-replay.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';

function point(id: string, text: string): DialogueAnswer['points'][number] {
  return {
    id,
    text,
    kind: 'finding',
    basis: '推断',
    sources: [],
    conditions: [],
    addresses: ['q1'],
  };
}
function receipt(
  turnId: string,
  message: string,
  details: Partial<DialogueAnswer>,
): DialogueReceipt {
  return {
    turnId,
    seat: turnId.startsWith('A') ? 'A' : 'B',
    operationId: turnId,
    artifactHash: 'f'.repeat(64),
    answer: {
      proposal: {
        version: 1,
        kind: 'candidate',
        message,
        frontier: { summary: message, nextSteps: [], unresolved: [] },
      },
      points: [],
      replies: [],
      followUps: [],
      ...details,
    },
  };
}
function stateFor(rounds: Array<DialogueRound['replies']>) {
  const state = createBilateralDialogueState(
    { purpose: 'DIAGNOSE', maxDiscussionRounds: 6 },
    reasoningSidebarFixture('active').unit.dialogue!.slots,
  );
  state.version = DirectedDialogueVersion;
  state.directed = {
    topicVersion: 4,
    decisions: [],
    invalidated: [],
    inputStart: 0,
    intent: {
      purpose: 'DIAGNOSE',
      stageGoal: 'EVALUATION',
      subject: '资源',
      deliverable: '评价约束',
      requirements: ['是否冲突'],
    },
  };
  state.rounds = rounds.map((replies, i) => ({
    round: i,
    generation: i + 1,
    phase: i % 2 ? 'RESPOND' : 'DRAFT',
    independent: false,
    replies,
  }));
  state.round = rounds.length - 1;
  state.generation = rounds.length;
  state.phase = state.rounds.at(-1)!.phase;
  return state;
}

it('keeps the speaker and original Unicode page for independent, revised, and partially accepted positions', () => {
  const a1 = receipt('A1', '旧推理', {
    points: [point('same', '同一句话 😀'), point('old', '分区没有代价')],
  });
  const b1 = receipt('B1', '另一席的长篇原论证', {
    points: [point('peer', '同一句话 😀')],
    replies: [{ target: 'A1#old', disposition: 'ACCEPT', reason: '我当时同意旧版。' }],
  });
  const a3 = receipt('A3', '加入等待后仍可分区。', {
    points: [{ ...point('revised', '排队会增加等待。'), supersedes: 'A1#old' }],
    replies: [
      {
        target: 'B1#peer',
        disposition: 'PARTIAL',
        reason: '我只接受互斥约束。',
        checks: [
          {
            method: 'SCENARIO',
            requirement: 'q1',
            probe: '两个请求',
            observed: '同时到达',
            consequence: '等待一项',
          },
        ],
      },
    ],
  });
  const b4 = receipt('B4', '保留自己的意见。', { points: [point('other', '没有核对等待分布。')] });
  const state = stateFor([{ A: a1, B: b1 }, { A: a3, B: b4 }, {}]);
  const a = projectSeatMemory(state, 'A', 5000)!;
  const b = projectSeatMemory(state, 'B', 5000)!;
  expect(a).toMatchObject({ seat: 'A', topicVersion: 4, omitted: 0 });
  expect(a.entries.filter((n) => n.kind === 'POSITION').map((n) => n.ref)).toEqual([
    'A3#revised',
    'A1#same',
  ]);
  expect(a.entries).toContainEqual(
    expect.objectContaining({
      kind: 'REPLY',
      turnId: 'A3',
      target: 'B1#peer',
      disposition: 'PARTIAL',
      observation: '同时到达',
    }),
  );
  expect(b.entries.filter((n) => n.kind === 'REPLY')).toEqual([]);
  expect(
    [...a.entries, ...b.entries].every((n) =>
      n.turnId.startsWith(a.entries.includes(n) ? 'A' : 'B'),
    ),
  ).toBe(true);
  const reply = a.entries.find((n) => n.kind === 'REPLY')!;
  const remainder = Array.from(canonicalJson(a3.answer)).slice(reply.offset).join('');
  expect(remainder.startsWith(canonicalJson(a3.answer.replies[0]))).toBe(true);
  expect(a.entries).toContainEqual(
    expect.objectContaining({
      kind: 'PUBLIC_ARGUMENT',
      view: 'message',
      offset: 0,
      text: a3.answer.proposal.message,
    }),
  );
  expect(canonicalJson(a)).not.toContain(b1.answer.proposal.message);
  expect(canonicalJson(b)).not.toContain('A3#revised');
});

it('remembers each seat’s own reply to the user and its reservations only for a still-current stage', () => {
  const a1 = receipt('A1', '最初的判断', { points: [point('p', '有冲突。')] });
  const b1 = receipt('B1', '反方核查', { points: [point('p', '按时段分析。')] });
  const a3 = receipt('A3', '我限定固定时段。', {
    replies: [{ target: 'B1#p', disposition: 'ACCEPT', reason: '按时段比较' }],
    inputReplies: [{ supplementId: 'input', disposition: 'PARTIAL', reason: '只接受时段条件' }],
    stage: {
      kind: 'PROPOSE',
      actionKind: 'REVIEW',
      nextStep: '评价时段',
      use: '固定容量',
      items: [{ requirement: 'q1', status: 'ANSWERED', refs: ['A1#p', 'B1#p'] }],
      reservations: [{ ref: 'A1#p', impact: 'LIMITS_CONCLUSION', reason: '容量可能变更' }],
    },
  });
  const b4 = receipt('B4', '我的评价仍待比较。', {
    replies: [{ target: 'A1#p', disposition: 'DEFER', reason: '还缺数据' }],
    inputReplies: [{ supplementId: 'input', disposition: 'DEFER', reason: '说明了样本不足' }],
    stage: {
      kind: 'ASSESS',
      offerTurnId: 'A3',
      readiness: 'BLOCKED',
      reason: '缺另一组时段',
      reservations: [{ ref: 'B1#p', impact: 'BLOCKS_ACTION', reason: '另一组原始时段缺失' }],
    },
  });
  const state = stateFor([{ A: a1, B: b1 }, { A: a3, B: b4 }, {}]);
  state.directed!.inputObligations = [{ id: 'input', affected: ['A1#p'] }];
  const a = projectSeatMemory(state, 'A', 5000)!,
    b = projectSeatMemory(state, 'B', 5000)!;
  expect(a.entries).toContainEqual(
    expect.objectContaining({ kind: 'INPUT_REPLY', supplementId: 'input', disposition: 'PARTIAL' }),
  );
  expect(b.entries).toContainEqual(
    expect.objectContaining({ kind: 'INPUT_REPLY', supplementId: 'input', disposition: 'DEFER' }),
  );
  expect(b.entries).toContainEqual(
    expect.objectContaining({ kind: 'RESERVATION', text: '另一组原始时段缺失', target: 'B1#p' }),
  );
  expect(canonicalJson(b)).not.toContain('容量可能变更');
  const reservation = b.entries.find((n) => n.kind === 'RESERVATION')!;
  expect(
    Array.from(canonicalJson(b4.answer))
      .slice(reservation.offset)
      .join('')
      .startsWith(canonicalJson(b4.answer.stage!.reservations[0])),
  ).toBe(true);
  state.directed!.invalidated = ['A1#p'];
  expect(
    projectSeatMemory(state, 'B', 5000)!.entries.some(
      (n) => n.kind === 'RESERVATION' || n.kind === 'PUBLIC_ARGUMENT',
    ),
  ).toBe(false);
  state.directed!.routing = { message: '请改看另一个问题' };
  expect(projectSeatMemory(state, 'A', 5000)).toBeUndefined();
  delete state.directed!.routing;
  state.directed!.topicVersion++;
  state.rounds = [state.rounds.at(-1)!];
  expect(projectSeatMemory(state, 'B', 5000)).toBeUndefined();
});

it('respects independent snapshots, current source grants and the last actual disposition', () => {
  const b1 = receipt('B1', '公开', { points: [point('p', '共享输入')] });
  const a1 = receipt('A1', '旧判断', {
    points: [point('old', '旧立场')],
  });
  const earlier = receipt('A2', '先接受', {
    replies: [{ target: 'B1#p', disposition: 'ACCEPT', reason: '先接受' }],
  });
  const a3 = receipt('A3', '仅自己的保密论证', {
    points: [{ ...point('private', '来源的秘密内容'), basis: '原件', sources: ['local-source'] }],
    replies: [
      {
        target: 'B1#p',
        disposition: 'RETAIN',
        reason: '保密核查改变判断',
        checks: [
          {
            method: 'SOURCE',
            requirement: 'q1',
            probe: '核时间',
            observed: '保密观测',
            consequence: '缩小使用范围',
            sources: ['local-source'],
          },
        ],
      },
    ],
  });
  const state = stateFor([{ A: a1, B: b1 }, { A: earlier }, { A: a3 }, {}]);
  const full = projectSeatMemory(state, 'A', 4096, new Set(['local-source']))!;
  expect(canonicalJson(full)).toContain('保密观测');
  const limited = projectSeatMemory(state, 'A', 4096)!;
  expect(limited.entries.some((n) => n.kind === 'REPLY')).toBe(false);
  expect(canonicalJson(limited)).not.toMatch(/保密|秘密|local-source/);
  state.rounds = [{ ...state.rounds[0]!, replies: { A: a1 }, independent: true }];
  expect(projectSeatMemory(state, 'B', 4096)).toBeUndefined();
});

it('carries a public follow-up only while the same branch is outstanding, within a UTF-8 byte budget', () => {
  const b1 = receipt('B1', '共享限制', { points: [point('p', '同机时段不可重叠。')] });
  const follow: DialogueAnswer['followUps'][number] = {
    target: 'B1#p',
    method: 'SCENARIO',
    requirement: 'q1',
    clue: '对照时段',
    check: '核对同时到达',
    impact: '改变允许的并发',
    sources: ['schedule'],
  };
  const a3 = receipt('A3', '查一组情况', {
    points: [point('own', '需在同一台机上比较。')],
    followUps: [follow],
  });
  const state = stateFor([{ B: b1 }, { A: a3 }, {}]);
  const id = 'e'.repeat(64);
  state.focus = { ...follow, id, pointRef: 'B1#p', suppliedBy: 'A' };
  const ids = new Set(['schedule']);
  const a = projectSeatMemory(state, 'A', 5000, ids)!;
  expect(a.entries).toContainEqual(
    expect.objectContaining({
      kind: 'OPEN_CHECK',
      target: 'B1#p',
      checkId: id,
      turnId: 'A3',
      sources: ['schedule'],
    }),
  );
  expect(
    projectSeatMemory(state, 'B', 5000, ids)!.entries.some((n) => n.kind === 'OPEN_CHECK'),
  ).toBe(false);
  expect(projectSeatMemory(state, 'A', 5000)!.entries.some((n) => n.kind === 'OPEN_CHECK')).toBe(
    false,
  );
  const frozen = canonicalJson(state);
  for (const limit of [0, 64, 128, 256, 512, 1024]) {
    const note = projectSeatMemory(state, 'A', limit, ids);
    if (note) expect(Buffer.byteLength(canonicalJson(note))).toBeLessThanOrEqual(limit);
  }
  expect(canonicalJson(state)).toBe(frozen);
  state.directed!.invalidated = ['B1#p'];
  expect(canonicalJson(projectSeatMemory(state, 'A', 5000, ids))).not.toContain('B1#p');
});

it('preserves distinct older branches before repeated descriptions of the latest route', () => {
  const route = (id: string, mechanism: string) => ({
    ...point(id, '记录' + id),
    kind: 'route' as const,
    alternative: { mechanism, tradeoff: '时间与空间' },
    conditions: ['相同输入'],
  });
  const early = receipt('A1', '保留两个方向', {
    points: [route('one', '流式处理'), route('two', '分批处理')],
  });
  const updates = receipt('A3', '补充流式实现的细节', {
    points: [route('three', '流式处理'), route('four', '流式处理')],
  });
  const state = stateFor([{ A: early }, { A: updates }, {}]);
  state.purpose = 'EXPLORE';
  const memory = projectSeatMemory(state, 'A', 4000)!;
  expect(
    memory.entries
      .filter((n) => n.kind === 'POSITION')
      .slice(0, 2)
      .map((n) => n.mechanism),
  ).toEqual(['流式处理', '分批处理']);
  const tiny = projectSeatMemory(state, 'A', 133)!;
  expect(tiny.entries.length).toBeGreaterThan(0);
  expect(tiny.entries[0]!.turnId).toBe('A3');
  expect(Buffer.byteLength(canonicalJson(tiny))).toBeLessThanOrEqual(133);
});

it('locates the actual array member even when earlier public prose quotes serialized field names', () => {
  const tricky = '😀 原样引用 "points":[ 和 "stage":，以及 "reservations":[ 与反斜线 \\。';
  const a1 = receipt('A1', '序言', { points: [point('p', '初步判断')] });
  const b1 = receipt('B1', '同一工况', { points: [point('p', '另一种判断')] });
  const a3 = receipt('A3', tricky, {
    inputReplies: [{ supplementId: 'i', disposition: 'PARTIAL', reason: tricky }],
    points: [point('first', tricky), point('second', '另一条原句。')],
    replies: [{ target: 'B1#p', disposition: 'PARTIAL', reason: tricky }],
    stage: {
      kind: 'PROPOSE',
      actionKind: 'REVIEW',
      nextStep: tricky,
      use: '仅评价',
      items: [{ requirement: 'q1', refs: ['A1#p'], status: 'ANSWERED' }],
      reservations: [
        { ref: 'A1#p', impact: 'LIMITS_CONCLUSION', reason: tricky },
        { ref: 'A1#p', impact: 'LATER', reason: '另有边界' },
      ],
    },
  });
  const state = stateFor([{ A: a1, B: b1 }, { A: a3 }, {}]);
  state.directed!.inputObligations = [{ id: 'i', affected: ['A1#p'] }];
  const notes = projectSeatMemory(state, 'A', 6000)!.entries;
  const expected = [
    [notes.find((n) => n.ref === 'A3#second'), a3.answer.points[1]],
    [notes.find((n) => n.kind === 'REPLY'), a3.answer.replies[0]],
    [notes.find((n) => n.kind === 'INPUT_REPLY'), a3.answer.inputReplies![0]],
    [
      notes.find((n) => n.kind === 'RESERVATION' && n.impact === 'LATER'),
      a3.answer.stage!.reservations[1],
    ],
  ] as const;
  const original = Array.from(canonicalJson(a3.answer));
  for (const [note, field] of expected) {
    expect(note).toBeDefined();
    expect(original.slice(note!.offset).join('').startsWith(canonicalJson(field))).toBe(true);
  }
});

it('hands the owning conversation the sealed report without private seat notes or page receipts', () => {
  const f = branchFixture(2000);
  try {
    const t = f.current().view.task,
      workUnitId = 'seat-memory-handoff';
    f.engine.userReasoningStart({
      taskId: t.id,
      workUnitId,
      expectedRevision: t.revision,
      expectedRunId: null,
      expectedOwnerEpoch: t.ownerEpoch,
      question: '核对共享设备并发的适用条件。',
      maxCalls: 16,
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
      runPolicy: { maxSteps: 18 },
    });
    f.settle(f.issue(), replayRouting('DIAGNOSE') as unknown as WorkProposal);
    let firstId = '';
    for (let position = 1; position <= 4; position++) {
      let step = f.issue();
      if (position === 1) firstId = step.turn!.id;
      if (position === 2) {
        f.settle(step, {
          readDiscussion: { kind: 'speech', turnId: firstId, offset: 0, view: 'message' },
        } as unknown as WorkProposal);
        step = f.issue();
      }
      const packet = JSON.parse(step.execution!.request.prompt.split('\n').at(-1)!);
      if (position === 2) expect(packet.speechPage.turnId).toBe(firstId);
      if (position === 4) {
        expect(packet.ownReadPages).toContainEqual(
          expect.objectContaining({ kind: 'speech', turnId: firstId }),
        );
        expect(packet.seatMemory).toMatchObject({ seat: 'B' });
      }
      f.settle(step, replaySpeech(packet, '工况决定是否可并行。') as unknown as WorkProposal);
    }
    const d = f.engine.userReasoningGet({ taskId: t.id, workUnitId }).unit.dialogue!;
    const sealed = f.artifacts.read(d.reportArtifactHash!).toString('utf8');
    const owner = f.issue();
    expect(owner.turn!.dialogueReportWorkUnitId).toBe(workUnitId);
    const packet = JSON.parse(
      owner
        .execution!.request.prompt.split('BEGIN_TASK_PACKET\n')[1]!
        .split('\nEND_TASK_PACKET')[0]!,
    );
    expect(packet.dialogueReports[0].reportArtifactHash).toBe(d.reportArtifactHash);
    expect(sealed).not.toMatch(/"(seatMemory|ownReadPages|deliveredReadings)":/);
    expect(canonicalJson(packet.dialogueReports)).not.toMatch(
      /"(seatMemory|ownReadPages|deliveredReadings)":/,
    );
  } finally {
    f.close();
  }
});
