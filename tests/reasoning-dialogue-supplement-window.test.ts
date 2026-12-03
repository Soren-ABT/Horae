import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import type { DialogueAnswer } from '../packages/contracts/src/reasoning-dialogue.js';
import type {
  UserMessageRecord,
  UserNextTurnResult,
  WorkProposal,
} from '../packages/contracts/src/user-task.js';
import { fitDialogueReadPage } from '../packages/kernel/src/directed-dialogue-read-window.js';
import type { DialogueHistoryPage } from '../packages/kernel/src/reasoning-dialogue-context.js';
import { branchFixture } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));
const intent = {
  purpose: 'DIAGNOSE',
  stageGoal: 'EVALUATION',
  subject: '评估样本',
  deliverable: '审视比较口径。',
  requirements: ['核对样本来源'],
};
const message = '样本'.repeat(3490) + '🧪最终只用盲测样本。';
const speech = (statement: string, fields: Partial<DialogueAnswer> = {}): DialogueAnswer => ({
  proposal: {
    kind: 'candidate',
    version: 1,
    message: statement,
    frontier: { summary: statement, nextSteps: [], unresolved: [] },
  },
  points: [],
  replies: [],
  followUps: [],
  ...fields,
});

function session(maxCalls = 40, history?: string) {
  const f = branchFixture(2500);
  fixtures.push(f);
  const taskId = randomUUID(),
    workUnitId = 'supplement-window';
  f.engine.userCreate(taskId, {
    ...f.input,
    maxOutputTokens: 8192,
    priceProfile: { ...f.input.priceProfile, inputTokenCeiling: 32768, outputTokenCeiling: 8192 },
  });
  const task = f.current(taskId).view.task;
  if (history) {
    const original: UserMessageRecord = {
      id: 'window-test-history',
      taskId,
      sequence: 1,
      role: 'user',
      kind: 'supplement',
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      operationId: null,
      turnId: null,
      artifactHash: f.artifacts.put(history).hash,
    };
    f.store.putRecord('user-message', original.id, original);
  }
  f.engine.userReasoningStart({
    taskId,
    workUnitId,
    expectedRevision: task.revision,
    expectedRunId: null,
    expectedOwnerEpoch: task.ownerEpoch,
    question: '评价可用样本。',
    maxCalls,
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1 },
    runPolicy: { maxSteps: 55 },
  });
  const unit = () => f.engine.userReasoningGet({ taskId, workUnitId }).unit;
  const issue = () => f.issue(taskId);
  const send = (t: UserNextTurnResult, body: unknown) => {
    expect(t.execution, unit().reason ?? '').toBeTruthy();
    f.settle(t, body as WorkProposal);
  };
  const packet = (t: UserNextTurnResult) => {
    const { request } = JSON.parse(f.artifacts.read(t.turn!.requestArtifactHash).toString('utf8'));
    return JSON.parse(request.prompt.split('\n').at(-1));
  };
  send(issue(), { relation: 'START', affected: [], intent });
  const before = unit();
  f.engine.userReasoningControl({
    taskId,
    workUnitId,
    expectedRevision: before.revision,
    expectedEpoch: before.epoch,
    action: 'ANSWER',
    message,
  });
  const reroute = issue(),
    routing = packet(reroute);
  expect(routing.userMessage).toBe(message);
  expect(JSON.stringify(routing).split(message)).toHaveLength(2);
  const original = unit().userMessages!.at(-1)!;
  expect(routing.supplements).toContainEqual(
    expect.objectContaining({
      id: original.id,
      artifactHash: original.artifactHash,
      textIn: 'userMessage',
    }),
  );
  send(reroute, { relation: 'SUPPLEMENT', affected: [], intent });
  const read = (t: UserNextTurnResult, offset: number, changes: Record<string, unknown> = {}) =>
    send(t, {
      readDiscussion: {
        kind: 'supplement',
        id: original.id,
        artifactHash: original.artifactHash,
        offset,
        ...changes,
      },
    });
  function readAll(t: UserNextTurnResult) {
    let text = '';
    for (;;) {
      const page = packet(t).supplementPage;
      expect(page.offset).toBe(Array.from(text).length);
      text += page.content;
      if (page.nextOffset === null) break;
      read(t, page.nextOffset);
      expect(unit().reason).toBeNull();
      t = issue();
    }
    expect(text).toBe(message);
    return t;
  }
  const amend = (text: string) => {
    const current = unit();
    f.engine.userReasoningControl({
      taskId,
      workUnitId,
      expectedRevision: current.revision,
      expectedEpoch: current.epoch,
      action: 'ANSWER',
      message: text,
    });
  };
  return { issue, unit, send, packet, original, read, readAll, amend };
}

function reachReview(s: ReturnType<typeof session>, readA: boolean, readB: boolean) {
  let first = s.issue();
  if (readA) first = s.readAll(first);
  const ref = first.turn!.id + '#sample';
  const inputReply = (complete: boolean) => [
    {
      supplementId: s.original.id,
      disposition: complete ? ('ACCEPT' as const) : ('PARTIAL' as const),
      reason: complete ? '核对了补充的完整原文。' : '只评价已收到的部分。',
    },
  ];
  s.send(
    first,
    speech('审阅样本是否适用。', {
      points: [
        {
          id: 'sample',
          text: '样本用途取决于来源。',
          kind: 'finding',
          basis: '推断',
          sources: [],
          conditions: [],
          addresses: ['q1'],
        },
      ],
      inputReplies: inputReply(readA),
    }),
  );
  let second = s.issue();
  expect(s.packet(second).supplementPage.offset).toBe(0);
  if (readB) second = s.readAll(second);
  s.send(
    second,
    speech('比较样本来源。', {
      inputReplies: inputReply(readB),
      replies: [
        {
          target: ref,
          disposition: 'PARTIAL',
          reason: '只能判断使用边界。',
          checks: [
            {
              requirement: 'q1',
              method: 'SCENARIO',
              probe: '若训练与评估属同一设备。',
              observed: '两组同源。',
              consequence: '只解释这组来源。',
            },
          ],
        },
      ],
    }),
  );
  const offer = s.issue();
  s.send(
    offer,
    speech('交回当前评价。', {
      stage: {
        kind: 'PROPOSE',
        actionKind: 'REVIEW',
        nextStep: '交回样本来源评价。',
        use: '限定已有比较。',
        items: [{ requirement: 'q1', status: 'ANSWERED', refs: [ref] }],
        reservations: [],
      },
    }),
  );
  return { turn: s.issue(), offerTurnId: offer.turn!.id };
}

it.each([false, true])(
  'sends the long correction once to routing and qualifies handoff until both seats have actually read it (B complete: %s)',
  (complete) => {
    const s = session();
    const { turn, offerTurnId } = reachReview(s, true, complete);
    s.send(
      turn,
      speech('可以交回评价。', {
        stage: {
          kind: 'ASSESS',
          offerTurnId,
          readiness: 'READY',
          reason: '适用边界明确。',
          reservations: [],
        },
      }),
    );
    const outcome = s.unit().dialogue!.outcome;
    expect(outcome).toMatchObject({
      kind: complete ? 'CONVERGED' : 'LIMITED',
      report: { stage: { state: complete ? 'READY' : 'CONDITIONAL' } },
    });
    if (outcome && 'report' in outcome && !complete)
      expect(outcome.report.unresolved.join(' ')).toContain('B 席');
  },
);

it('rejects a foreign original, wrong version, or false whole-input acknowledgement', () => {
  const s = session();
  s.read(s.issue(), 0, { id: 'foreign-work-unit' });
  expect(s.unit().reason).toBe('REASONING_DIALOGUE_INVALID');
  s.read(s.issue(), 0, { artifactHash: '0'.repeat(64) });
  expect(s.unit().reason).toBe('REASONING_DIALOGUE_INVALID');
  const t = s.issue();
  s.send(
    t,
    speech('已看完。', {
      points: [
        {
          id: 'p',
          text: '我接受。',
          kind: 'finding',
          basis: '设想',
          addresses: ['q1'],
          sources: [],
          conditions: [],
        },
      ],
      inputReplies: [
        { supplementId: s.original.id, disposition: 'ACCEPT', reason: '声称全文已读。' },
      ],
    }),
  );
  expect(s.unit().reason).toBe('REASONING_DIALOGUE_INVALID');
  expect(s.unit().dialogue!.rounds.at(-1)!.replies.A).toBeUndefined();
});

it('reads a long replacement in the routing seat before retiring the question and revokes the former supplement', () => {
  const s = session(),
    text = '工况'.repeat(4090) + '新任务是比较误差。';
  s.amend(text);
  const replacement = s.unit().userMessages!.at(-1)!;
  const choice = {
    relation: 'REPLACE',
    affected: [],
    intent: { ...intent, subject: '比较误差', deliverable: '比较两个误差' },
  };
  let t = s.issue();
  const first = s.packet(t).supplementPage;
  expect(first.id).toBe(replacement.id);
  expect(first.nextOffset).not.toBeNull();
  s.send(t, choice);
  expect(s.unit().reason).toBe('REASONING_DIALOGUE_INVALID');
  t = s.issue();
  let page = s.packet(t).supplementPage;
  let restored = page.content;
  while (page.nextOffset !== null) {
    s.send(t, {
      readDiscussion: {
        kind: 'supplement',
        id: replacement.id,
        artifactHash: replacement.artifactHash,
        offset: page.nextOffset,
      },
    });
    t = s.issue();
    page = s.packet(t).supplementPage;
    restored += page.content;
  }
  expect(restored).toBe(text);
  s.send(t, choice);
  expect(s.unit().question).toBe(text);
  t = s.issue();
  const p = s.packet(t);
  expect(p.question).toEqual({ supplementId: replacement.id });
  expect(p.supplements.map((m: { id: string }) => m.id)).toEqual([replacement.id]);
  s.read(t, 0);
  expect(s.unit().reason).toBe('REASONING_DIALOGUE_INVALID');
});

it('reports the unread user original when the last funded turn asks to read more', () => {
  const s = session(6);
  const { turn } = reachReview(s, false, false);
  s.read(turn, s.packet(turn).supplementPage.nextOffset);
  expect(s.unit().dialogue!.outcome).toMatchObject({
    kind: 'LIMITED',
    report: {
      limitReason: 'CALL_ALLOWANCE',
      stage: { state: 'UNCONFIRMED', readRequestTurnId: turn.turn!.id },
      unresolved: expect.arrayContaining([expect.stringContaining(s.original.id)]),
    },
  });
  expect(s.unit().dialogue!.discussion!.results).toHaveLength(0);
  expect(s.issue().turn?.dialogueReportWorkUnitId).toBe('supplement-window');
});

it('returns a UTF-8-safe prefix of a default history read that exceeds the local JSON budget and resumes exactly', () => {
  const text = '原文🧪"换行\n'.repeat(1100) + '末尾',
    original = Buffer.from(text),
    s = session(40, text);
  const expectedArtifactHash = createHash('sha256').update(original).digest('hex');
  let t = s.issue(),
    offset = 0,
    recovered = '';
  while (offset < original.length) {
    s.send(t, {
      recall: {
        kind: 'source',
        id: 'window-test-history',
        expectedArtifactHash,
        offsetBytes: offset,
      },
    });
    t = s.issue();
    const page = s.packet(t).readPages.at(-1);
    expect(page).toMatchObject({
      kind: 'source',
      id: 'window-test-history',
      artifactHash: expectedArtifactHash,
      offsetBytes: offset,
    });
    expect(page.lengthBytes).toBeGreaterThan(0);
    if (!offset) expect(page.lengthBytes).toBeLessThan(8192);
    expect(page.content).toBe(
      original.subarray(offset, offset + page.lengthBytes).toString('utf8'),
    );
    expect(page.contentHash).toBe(createHash('sha256').update(page.content).digest('hex'));
    recovered += page.content;
    offset += page.lengthBytes;
    expect(page.nextOffsetBytes).toBe(offset === original.length ? null : offset);
  }
  expect(recovered).toBe(text);
});

it('pages history search entries, preserving their source locator even for an oversized label', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    id: 'm' + i,
    artifactHash: 'a'.repeat(64),
    kind: 'message' as const,
    role: 'user' as const,
    label: '描述'.repeat(50),
    sequence: i,
  }));
  const page: DialogueHistoryPage = {
    kind: 'history',
    offset: 12,
    total: 29,
    nextOffset: 24,
    entries,
  };
  const part = fitDialogueReadPage(page, 1500);
  if (part?.kind !== 'history') throw Error('Missing history index');
  expect(part.entries).toEqual(entries.slice(0, part.entries.length));
  expect(part.entries.length).toBeGreaterThan(0);
  expect(part.entries.length).toBeLessThan(12);
  expect(part.nextOffset).toBe(12 + part.entries.length);
  expect(fitDialogueReadPage(page, 280)).toMatchObject({
    entries: [{ id: 'm0', artifactHash: entries[0]!.artifactHash, label: '…' }],
    nextOffset: 13,
  });
  expect(fitDialogueReadPage(page, 12)).toBeUndefined();
});
