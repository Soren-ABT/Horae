import { expect, it } from 'vitest';
import {
  DialogueIntentSchema,
  type BilateralDialogueState,
  type DialogueAnswer,
  type DialogueClaimCheck,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import {
  mentionsDialogueNumber,
  sameDialogueNumber,
  validateDialogueWitnesses,
  validDialogueCalculation,
} from '../packages/kernel/src/directed-dialogue-witness.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { reasoningSidebarFixture } from './fixtures/reasoning-sidebar.js';
import { parseDialogueSubmission } from '../packages/kernel/src/reasoning-dialogue.js';
import { stageAnswerInstructions } from '../packages/kernel/src/directed-dialogue-stage-prompts.js';

const calculation = {
  kind: 'CALCULATION' as const,
  operation: 'MEAN' as const,
  operands: ['2', '4'],
  result: '3',
};
const speech = (message: string): DialogueAnswer => ({
  proposal: {
    version: 1,
    kind: 'candidate',
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
  },
  points: [],
  replies: [],
  followUps: [],
});

it('leaves the numeric answer and exchange positions for each seat to determine', () => {
  function template(exchange: boolean) {
    const line = stageAnswerInstructions(exchange, exchange, true)
      .split('\n')
      .find((part) => part.includes('{"proposal":'))!;
    return JSON.parse(line.slice(line.indexOf('{"proposal":')));
  }
  const opening = template(false);
  expect(opening.replies).toEqual([]);
  expect(opening.discussion).toBeUndefined();
  expect(opening.points[0].result.value).toMatch(/^<.+>$/u);
  const exchange = template(true);
  const reply = exchange.replies[0];
  expect(reply.disposition).toMatch(/^<.+>$/u);
  expect(exchange.discussion.status).toMatch(/^<.+>$/u);
  const witness = reply.checks[0].witness;
  expect(witness.operands.length).toBeGreaterThan(0);
  for (const field of [witness.operation, ...witness.operands, witness.result]) {
    expect(field).toMatch(/^<.+>$/u);
  }
});

it('reads explicit absence of a numeric claim without treating it as a verified value', () => {
  const point = {
    id: 'p1',
    kind: 'finding',
    addresses: ['q1'],
    text: '双方同意。',
    basis: '推断',
    conditions: [],
    sources: [],
  };
  const check = {
    requirement: 'q1',
    method: 'BOUNDARY',
    probe: '所列边界',
    observed: '均适用',
    consequence: '在该边界内成立',
  };
  const reply = { target: 'turn#finding', disposition: 'ACCEPT', reason: '已经核对' };
  const encode = (result: unknown, forResult: unknown) =>
    JSON.stringify({
      ...speech('核对了范围。'),
      points: [{ ...point, result }],
      replies: [{ ...reply, checks: [{ ...check, forResult }] }],
    });
  expect(parseDialogueSubmission(encode(null, false))).toMatchObject({
    points: [point],
    replies: [{ ...reply, checks: [check] }],
  });
  expect(JSON.stringify(parseDialogueSubmission(encode(null, false)))).not.toMatch(
    /"result"|"forResult"/,
  );
  expect(() => parseDialogueSubmission(encode({ value: '一致' }, false))).toThrow();
  expect(() => parseDialogueSubmission(encode(null, 'false'))).toThrow();
});

it('checks arithmetic with exact signed decimals and fractions, including zero and undefined quotients', () => {
  expect(validDialogueCalculation(calculation)).toBe(true);
  expect(validDialogueCalculation({ ...calculation, result: '4' })).toBe(false);
  expect(
    validDialogueCalculation({
      ...calculation,
      operation: 'SUM',
      operands: ['0.1', '0.2'],
      result: '0.3',
    }),
  ).toBe(true);
  expect(
    validDialogueCalculation({
      ...calculation,
      operation: 'DIFFERENCE',
      operands: ['-.5', '2/3'],
      result: '-7/6',
    }),
  ).toBe(true);
  expect(
    validDialogueCalculation({
      ...calculation,
      operation: 'PRODUCT',
      operands: ['2.5e-2', '4'],
      result: '1/10',
    }),
  ).toBe(true);
  expect(
    validDialogueCalculation({
      ...calculation,
      operation: 'QUOTIENT',
      operands: ['1', '0'],
      result: '0',
    }),
  ).toBe(false);
  expect(
    validDialogueCalculation({ ...calculation, operation: 'QUOTIENT', operands: ['2', '3', '4'] }),
  ).toBe(false);
  expect(sameDialogueNumber('1e-2', '1/100')).toBe(true);
  expect(sameDialogueNumber('1/0', '5')).toBe(false);
  expect(sameDialogueNumber('1 + 2', '3')).toBe(false);
  for (const text of ['13', '-3', '0.3', '3e4', '1/3', 'q3', '2 / 3', '1,303']) {
    expect(mentionsDialogueNumber(text, '3'), text).toBe(false);
  }
  expect(mentionsDialogueNumber('结果为3.00 kg。', '3.00')).toBe(true);
  expect(mentionsDialogueNumber('{"均值":3}', '3')).toBe(true);
  expect(mentionsDialogueNumber('实测 13 kg。', '3', '3 kg', 'kg')).toBe(false);
  expect(mentionsDialogueNumber('实测 3 kgf。', '3', '3 kg', 'kg')).toBe(false);
  expect(mentionsDialogueNumber('单位 kg，均值为 3。', '3', '单位 kg，均值为 3', 'kg')).toBe(true);
  const mixed = '长度 3 m，质量 4 kg。';
  expect(mentionsDialogueNumber(mixed, '3', mixed, 'kg')).toBe(false);
  expect(mentionsDialogueNumber(mixed, '4', mixed, 'kg')).toBe(true);
  const table = '| 长度 | 3 | m | 质量 | 3 | kg |';
  expect(mentionsDialogueNumber(table, '3', table, 'kg')).toBe(true);
  expect(mentionsDialogueNumber('单位 kg，拟用 3 m。', '3', '单位 kg，拟用 3', 'kg')).toBe(false);
});

it('validates a quote only against contiguous original UTF-8 bytes actually delivered to this seat', () => {
  const state = reasoningSidebarFixture('active').unit.dialogue as BilateralDialogueState;
  const head = '数据🌱：',
    allowed = '均值为 5。',
    hidden = '另一个组为 8。',
    tail = '待补实验。';
  const source = Buffer.from(head + allowed + hidden + tail);
  const hash = 'a'.repeat(64),
    id = 'm1';
  state.deliveredReadings = {
    A: [
      {
        kind: 'source',
        id,
        artifactHash: hash,
        byteRanges: [
          [Buffer.byteLength(head), Buffer.byteLength(head + allowed)],
          [Buffer.byteLength(head + allowed + hidden), source.length],
        ],
      },
    ],
    B: [{ kind: 'source', id, artifactHash: hash, byteRanges: [[0, source.length]] }],
  };
  const answer = (text: string) => ({
    ...speech('保留分组。'),
    replies: [
      {
        target: 't#x',
        disposition: 'ACCEPT' as const,
        reason: '核对了原始记录。',
        checks: [
          {
            method: 'SOURCE' as const,
            requirement: 'q1',
            probe: '读数据表中的均值。',
            observed: '读取指定组。',
            consequence: '限定为该组。',
            sources: [id],
            witness: { kind: 'QUOTE' as const, sourceId: id, text },
          },
        ],
      },
    ],
  });
  const read = (h: string) => {
    expect(h).toBe(hash);
    return source;
  };
  expect(() => validateDialogueWitnesses(answer(allowed), state, 'A', read)).not.toThrow();
  const unlinked = answer(allowed);
  unlinked.replies[0]!.checks[0]!.sources = [];
  expect(() => validateDialogueWitnesses(unlinked, state, 'A', read)).toThrow(
    expect.objectContaining({ message: expect.stringContaining('sources:[witness.sourceId]') }),
  );
  expect(() => validateDialogueWitnesses(answer(hidden), state, 'B', read)).not.toThrow();
  for (const missing of [hidden, allowed + tail, '均值为 8。', '均值为5。'])
    expect(() => validateDialogueWitnesses(answer(missing), state, 'A', read)).toThrow(
      expect.objectContaining({ code: 'REASONING_QUOTE_MISMATCH' }),
    );
  delete state.deliveredReadings;
  const entry = {
    id,
    kind: 'message' as const,
    label: '更正',
    role: 'user' as const,
    sequence: 2,
    artifactHash: hash,
  };
  const full = { visibleSourceIds: [id], entries: [{ ...entry, content: source.toString() }] };
  expect(() => validateDialogueWitnesses(answer(hidden), state, 'B', read, full)).not.toThrow();
  const partial = {
    visibleSourceIds: [id],
    entries: [
      {
        ...entry,
        excerpts: [
          { offsetBytes: Buffer.byteLength(head), content: allowed },
          { offsetBytes: Buffer.byteLength(head + allowed + hidden), content: tail },
        ],
      },
    ],
  };
  expect(() => validateDialogueWitnesses(answer(allowed), state, 'A', read, partial)).not.toThrow();
  for (const quote of [hidden, allowed + tail])
    expect(() => validateDialogueWitnesses(answer(quote), state, 'A', read, partial)).toThrow(
      expect.objectContaining({ code: 'REASONING_QUOTE_MISMATCH' }),
    );
  expect(() =>
    validateDialogueWitnesses(answer(hidden), state, 'A', read, { ...full, visibleSourceIds: [] }),
  ).toThrow(expect.objectContaining({ code: 'REASONING_QUOTE_MISMATCH' }));
  expect(() =>
    validateDialogueWitnesses(answer(hidden), state, 'A', read, {
      ...full,
      entries: [{ ...entry, excerpts: [{ offsetBytes: 0, content: hidden }] }],
    }),
  ).toThrow(expect.objectContaining({ code: 'REASONING_QUOTE_MISMATCH' }));
});

it('requires the other seat to read the original before endorsing a quotation it saw in a peer speech', () => {
  const f = branchFixture(1600);
  try {
    const task = f.current().view.task;
    const id = { taskId: task.id, workUnitId: 'joint-source-check' };
    const unit = () => f.engine.userReasoningGet(id).unit;
    const quote = '稳态样本只取自晚间时段。';
    const prefix = '观测记录。'.repeat(12000);
    const artifactHash = f.artifacts.put(prefix + quote + prefix).hash;
    const sourceId = 'observation-notebook';
    f.store.putRecord('user-message', sourceId, {
      id: sourceId,
      taskId: task.id,
      sequence: 1,
      role: 'assistant',
      kind: 'answer',
      operationId: null,
      turnId: null,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      artifactHash,
    });
    f.engine.userReasoningStart({
      ...id,
      expectedRevision: task.revision,
      expectedOwnerEpoch: task.ownerEpoch,
      expectedRunId: null,
      question: '现有样本能否支撑全天覆盖？',
      maxCalls: 16,
      runPolicy: { maxSteps: 20 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
    });
    const submit = (turn: ReturnType<typeof f.issue>, value: unknown) =>
      f.settle(turn, value as WorkProposal);
    const prompt = (turn: ReturnType<typeof f.issue>) =>
      JSON.parse(f.artifacts.read(turn.turn!.requestArtifactHash).toString()).request
        .prompt as string;
    const readOriginal = {
      recall: {
        kind: 'source',
        id: sourceId,
        expectedArtifactHash: artifactHash,
        offsetBytes: Buffer.byteLength(prefix),
        maxBytes: Buffer.byteLength(quote),
      },
    };
    submit(f.issue(), {
      relation: 'START',
      affected: [],
      intent: {
        purpose: 'DIAGNOSE',
        stageGoal: 'EVALUATION',
        subject: '采样时段',
        deliverable: '评价全天外推',
        requirements: ['核对原始时段记录'],
      },
    });
    const opening = f.issue();
    expect(prompt(opening)).not.toContain(quote);
    submit(opening, readOriginal);
    const a = f.issue();
    expect(prompt(a)).toContain(quote);
    submit(a, {
      ...speech('我读到「' + quote + '」；全天外推缺少日间观测。'),
      points: [
        {
          id: 'period',
          kind: 'finding',
          basis: '原件',
          addresses: ['q1'],
          sources: [sourceId],
          conditions: ['本批样本'],
          text: '原始记录限定观测时段。',
        },
      ],
    });
    const b = f.issue();
    expect(b.turn?.reasoning?.dialogue?.seat).toBe('B');
    const bPrompt = prompt(b);
    expect(bPrompt).toContain(quote);
    const packet = JSON.parse(bPrompt.split('\n').at(-1)!);
    expect(JSON.stringify([packet.history, packet.readPages])).not.toContain(quote);
    const reply = {
      ...speech('据先前原文核对，日间外推缺证据。'),
      replies: [
        {
          target: a.turn!.id + '#period',
          disposition: 'ACCEPT',
          reason: '适用范围应限于已观测时段。',
          checks: [
            {
              requirement: 'q1',
              method: 'SOURCE',
              sources: [sourceId],
              probe: '查找采样时段的原句。',
              observed: quote,
              consequence: '排除仅由这份记录支持的日间外推。',
              witness: { kind: 'QUOTE', sourceId, text: quote },
            },
          ],
        },
      ],
    };
    submit(b, reply);
    expect(unit().reason).toBe('REASONING_QUOTE_MISMATCH');
    const retry = f.issue();
    expect(retry.turn?.reasoning?.dialogue?.seat).toBe('B');
    submit(retry, readOriginal);
    const confirmed = f.issue();
    expect(prompt(confirmed)).toContain('对照原文可用');
    submit(confirmed, reply);
    expect(unit().reason).toBeNull();
    expect(unit().dialogue!.rounds.find((round) => round.replies.B)?.replies.B?.turnId).toBe(
      confirmed.turn!.id,
    );
  } finally {
    f.close();
  }
});

it.each([
  ['9 kg', '9 kg', false],
  ['9 kg', '3 kg', false],
  ['3 kg', '3 kg', true],
] as const)(
  'delivers %s in one turn and records numeric attribution only when its excerpt %s matches',
  (value, excerpt, attributed) => {
    const f = branchFixture(1000);
    try {
      const task = f.current().view.task,
        workUnitId = 'confirmed-mean';
      const id = { taskId: task.id, workUnitId };
      const unit = () => f.engine.userReasoningGet(id).unit;
      const deliver = (turn: ReturnType<typeof f.issue>, data: unknown) => {
        expect(turn.execution, unit().reason ?? '').toBeTruthy();
        f.settle(turn, data as WorkProposal);
      };
      f.engine.userReasoningStart({
        ...id,
        expectedRevision: task.revision,
        expectedOwnerEpoch: task.ownerEpoch,
        expectedRunId: null,
        question: '给两个等权观测 2 kg 和 4 kg 的正式表格填入均值。',
        maxCalls: 13,
        execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
        runPolicy: { maxSteps: 20 },
      });
      const intent = {
        purpose: 'DIAGNOSE',
        stageGoal: 'DECISION',
        subject: '表内均值',
        deliverable: '正式表格的数值',
        requirements: ['核对等权均值及单位'],
        numericRequirements: ['q1'],
      };
      expect(
        DialogueIntentSchema.safeParse({ ...intent, numericRequirements: ['q2'] }).success,
      ).toBe(false);
      deliver(f.issue(), { relation: 'START', intent, affected: [] });
      const a = f.issue(),
        ref = a.turn!.id + '#mean';
      deliver(a, {
        ...speech('等权均值为 3 kg。'),
        points: [
          {
            id: 'mean',
            kind: 'finding',
            basis: '推断',
            text: '等权均值',
            conditions: ['共同单位、等权'],
            addresses: ['q1'],
            sources: [],
            result: { value: '3', unit: 'kg' },
          },
        ],
      });
      const check: DialogueClaimCheck = {
        method: 'DERIVATION',
        requirement: 'q1',
        probe: '逐项相加除以项数。',
        observed: '两数之和为 6 kg。',
        consequence: '表中采用等权均值。',
        witness: calculation,
        forResult: true,
      };
      const reply = (c: DialogueClaimCheck) => ({
        ...speech('我从原始观测独立复算。'),
        replies: [{ target: ref, disposition: 'ACCEPT', reason: '复算后支持。', checks: [c] }],
      });
      const wrong = f.issue();
      deliver(wrong, reply({ ...check, witness: { ...calculation, result: '4' } }));
      expect(unit().reason).toBe('REASONING_CALCULATION_MISMATCH');
      const retry = f.issue();
      const readPacket = (turn: typeof retry) =>
        JSON.parse(
          JSON.parse(f.artifacts.read(turn.turn!.requestArtifactHash).toString())
            .request.prompt.split('\n')
            .at(-1)!,
        );
      expect(readPacket(retry)).toMatchObject({
        seat: 'B',
        lastAttempt: 'REASONING_CALCULATION_MISMATCH',
      });
      expect(readPacket(retry).correction).toContain('MEAN(2, 4)');
      deliver(retry, reply(check));
      const offer = f.issue();
      expect(readPacket(offer)).not.toHaveProperty('correction');
      expect(readPacket(offer)).not.toHaveProperty('lastAttempt');
      deliver(offer, {
        ...speech('表中填写已核对数值。'),
        stage: {
          kind: 'PROPOSE',
          actionKind: 'APPLY',
          nextStep: '填写等权均值。',
          use: '仅用于此样本。',
          items: [{ requirement: 'q1', refs: [ref], status: 'ANSWERED', resultRef: ref }],
          reservations: [],
        },
      });
      deliver(f.issue(), {
        ...speech('此版本可用于表格。'),
        stage: {
          kind: 'ASSESS',
          offerTurnId: offer.turn!.id,
          readiness: 'READY',
          reason: '精确值与独立计算相符。',
          reservations: [],
        },
      });
      const reportHash = unit().dialogue!.reportArtifactHash;
      expect(unit().dialogue!.outcome?.kind).toBe('CONVERGED');
      function publish(value: string, excerpt: string) {
        const turn = f.issue();
        deliver(turn, {
          ...proposal('candidate', '正式表中填写 ' + value + '。'),
          dialogueUse: {
            workUnitId,
            reportArtifactHash: reportHash,
            decision: 'USED',
            refs: [ref],
            reason: '采用独立复算的值。',
            stageUse: {
              offerTurnId: offer.turn!.id,
              scope: 'CONCLUSION',
              reservationRefs: [],
              valueMentions: [{ requirement: 'q1', excerpt }],
            },
          },
        });
        return f.current().messages.find((m) => m.turnId === turn.turn!.id);
      }
      const message = publish(value, excerpt);
      expect(f.artifacts.read(message!.artifactHash).toString()).toBe(
        '正式表中填写 ' + value + '。',
      );
      expect(Boolean(unit().dialogue!.directed!.use)).toBe(attributed);
      expect(message!.reportRequest?.workUnitId).toBe(workUnitId);
      expect(Boolean(message!.reportRequest?.numericUnconfirmed)).toBe(!attributed);
      expect(f.current().run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(unit().dialogue!.deliveredTurnId).toBe(message!.turnId);
    } finally {
      f.close();
    }
  },
);
