import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  DirectedDialogueVersion,
  DialogueReportContextFieldsSchema,
  DialogueReportSchema,
} from '../packages/contracts/src/reasoning-dialogue.js';
import type { WorkProposal } from '../packages/contracts/src/user-task.js';
import { projectDirectedReport } from '../packages/kernel/src/directed-dialogue-report.js';
import { reasoningReceiptValueRetentionPolicy } from '../packages/kernel/src/retention-reasoning.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { reasoningAnswerReceipt } from '../packages/contracts/src/reasoning-assist.js';
import { reasoningSidebarFixture } from './fixtures/reasoning-sidebar.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { recordConsumerInputExposure } from '../packages/kernel/src/directed-dialogue-consumer-input.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import { setToolRuleLayer } from '../packages/kernel/src/tool-rule-state.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';

it('reconciles historical trimmed submissions and applies byte-exact acknowledgement to new text', () => {
  const unit = reasoningSidebarFixture('active').unit;
  const id = randomUUID();
  const command = {
    taskId: unit.taskId,
    workUnitId: unit.workUnitId,
    expectedRevision: 7,
    expectedEpoch: 2,
    action: 'ANSWER' as const,
    messageId: id,
    message: '  同一段原话。\n',
  };
  const saved = {
    id,
    artifactHash: 'a'.repeat(64),
    text: '同一段原话。',
    submission: { revision: 7, epoch: 2 },
  };
  expect(reasoningAnswerReceipt({ ...unit, userMessages: [saved] }, command)).toBe('RECEIVED');
  const modern = { ...saved, submission: { ...saved.submission, textFormat: 'ORIGINAL' as const } };
  expect(reasoningAnswerReceipt({ ...unit, userMessages: [modern] }, command)).toBe('CONFLICT');
  expect(
    reasoningAnswerReceipt(
      { ...unit, userMessages: [{ ...modern, text: command.message }] },
      command,
    ),
  ).toBe('RECEIVED');
});

it('accepts a late correction for its displayed recipient and fences the dispatched seat and previous conclusions', () => {
  const f = branchFixture(1000);
  try {
    const task = f.current().view.task;
    const key = { taskId: task.id, workUnitId: 'late-input' };
    const current = () => f.engine.userReasoningGet(key);
    const send = (turn: ReturnType<typeof f.issue>, payload: unknown) =>
      f.settle(turn, payload as WorkProposal);
    f.engine.userReasoningStart({
      ...key,
      expectedRevision: task.revision,
      expectedOwnerEpoch: task.ownerEpoch,
      expectedRunId: null,
      question: '评价两个样本的频率估计。',
      maxCalls: 5,
      runPolicy: { maxSteps: 14 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1 },
    });
    expect(current().allowedActions.answerDelivery).toBe('DISCUSSION');
    send(f.issue(), {
      relation: 'START',
      affected: [],
      intent: {
        purpose: 'DIAGNOSE',
        stageGoal: 'EVALUATION',
        subject: '观测',
        deliverable: '判断估计的适用条件',
        requirements: ['两次观测是否独立'],
      },
    });
    const previous = f.issue();
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      operationId: previous.execution!.operationId,
    });
    const before = current();
    expect(before.allowedActions).toMatchObject({
      answer: true,
      answerDelivery: 'CONSUMER_UNREVIEWED',
    });
    const command = {
      ...key,
      action: 'ANSWER' as const,
      expectedRevision: before.unit.revision,
      expectedEpoch: before.unit.epoch,
      messageId: randomUUID(),
      message: '第二条观测是第一条的重复录入。',
    };
    expect(() =>
      f.engine.userReasoningControl({ ...command, expectedAnswerDelivery: 'DISCUSSION' }),
    ).toThrow(/recipient/i);
    expect(() => f.engine.userReasoningControl(command)).toThrow(/allowance/i);
    expect(current().unit.userMessages ?? []).toHaveLength(0);
    const confirmed = {
      ...command,
      expectedRevision: before.unit.revision - 1,
      expectedAnswerDelivery: 'CONSUMER_UNREVIEWED' as const,
    };
    for (const changed of [
      { expectedRevision: before.unit.revision + 1 },
      { expectedEpoch: before.unit.epoch + 1 },
      { messageId: undefined },
    ]) {
      expect(() => f.engine.userReasoningControl({ ...confirmed, ...changed })).toThrow(
        expect.objectContaining({ code: 'REASONING_VERSION_CONFLICT' }),
      );
    }
    expect(() =>
      f.engine.userReasoningControl({ ...confirmed, expectedAnswerDelivery: 'DISCUSSION' }),
    ).toThrow(expect.objectContaining({ code: 'REASONING_ANSWER_DESTINATION_CHANGED' }));
    const returned = f.engine.userReasoningControl(confirmed);
    const { outcome, reportArtifactHash } = returned.unit.dialogue!;
    expect(returned.unit.state).toBe('RETURNED');
    expect(outcome?.kind).toBe('LIMITED');
    if (!outcome || !('report' in outcome)) throw new Error('Missing late-input report');
    const report = DialogueReportSchema.parse(outcome.report);
    expect(report).toMatchObject({
      limitReason: 'UNREVIEWED_INPUT',
      accepted: [],
      decisions: [],
      points: [],
      supplements: [command.message],
      unreviewedInputs: [{ id: command.messageId, supplementIndex: 0 }],
    });
    expect(reasoningReceiptValueRetentionPolicy(returned)?.snapshots).toBeDefined();
    expect(f.engine.userReasoningControl(confirmed).unit.userMessages).toHaveLength(1);
    f.finish(previous, proposal('candidate', '旧前提下两条观测均独立。'));
    expect(current().unit.dialogue!.reportArtifactHash).toBe(reportArtifactHash);
    expect(current().unit.callsAllocated).toBe(before.unit.callsAllocated);
    const root = f.issue();
    expect(root.turn!.reasoning).toBeFalsy();
    const raw = JSON.parse(f.artifacts.read(root.turn!.requestArtifactHash).toString()).request
      .prompt;
    expect(raw).toContain('第二条观测是第一条的重复录入。');
    expect(raw).not.toContain('旧前提下两条观测均独立。');
    const receipt = {
      workUnitId: key.workUnitId,
      reportArtifactHash: reportArtifactHash!,
      refs: [],
      reason: '按更正后的观测解释结果。',
    };
    send(root, {
      ...proposal('candidate', '第一条与第二条可以视为两个样本。'),
      dialogueUse: { ...receipt, decision: 'USED' },
    });
    expect(current().unit.dialogue!.deliveredTurnId).toBeUndefined();
    const missing = f.issue();
    send(missing, { ...proposal(), dialogueUse: { ...receipt, decision: 'SET_ASIDE' } });
    expect(current().unit.dialogue!.deliveredTurnId).toBeUndefined();
    resumeAfterReceiptLimit(f);
    const corrected = f.issue();
    send(corrected, {
      ...proposal('candidate', '重复录入不能增加独立样本数。此更正尚未经过双方复核。'),
      dialogueUse: { ...receipt, decision: 'QUALIFIED', unreviewedInputIds: [command.messageId] },
    });
    expect(current().unit.dialogue!.deliveredTurnId).toBe(corrected.turn!.id);
    expect(current().unit.userMessages).toHaveLength(1);
    expect(current().unit.callsAllocated).toBe(before.unit.callsAllocated);
  } finally {
    f.close();
  }
});

it('indexes the complete original of a long late correction, including escaped characters', () => {
  const source = '原始观测值及重复测量记录'.repeat(530) + '«"测量"» 🐼\n';
  const report = DialogueReportSchema.parse({
    version: DirectedDialogueVersion,
    purpose: 'DIAGNOSE',
    question: '观测是否独立？',
    completion: 'LIMITED',
    limitReason: 'UNREVIEWED_INPUT',
    decisions: [],
    snapshots: [],
    points: [],
    replies: [],
    unresolved: ['尚未复核。'],
    nextSteps: [],
    accepted: [],
    supplements: ['旧补充 "\u300d" 🐼\n', source],
    unreviewedInputs: [{ id: 'late', artifactHash: 'a'.repeat(64), supplementIndex: 1 }],
  });
  const original = canonicalJson(report);
  const view = projectDirectedReport(report, original);
  expect(DialogueReportContextFieldsSchema.safeParse(view).success).toBe(true);
  const entry = view.page!.supplementIndex![0]!;
  expect(JSON.parse(original.slice(entry.start, entry.end))).toBe(source);
  expect(projectDirectedReport(report, original, entry.start).page!.content).toBe(
    original.slice(entry.start, entry.start + 2048),
  );
  const emoji = original.lastIndexOf('🐼');
  const inside = projectDirectedReport(report, original, emoji + 1).page!;
  expect(inside.offset).toBe(emoji);
  expect(inside.content.startsWith('🐼')).toBe(true);
  const ref = report.unreviewedInputs![0]!;
  expect(
    DialogueReportSchema.safeParse({
      ...report,
      unreviewedInputs: [ref, { ...ref, supplementIndex: 0 }],
    }).success,
  ).toBe(false);
  expect(
    DialogueReportSchema.safeParse({
      ...report,
      unreviewedInputs: [ref, { ...ref, id: 'different' }],
    }).success,
  ).toBe(false);
});

function resumeAfterReceiptLimit(f: ReturnType<typeof branchFixture>) {
  const { view, run } = f.current();
  expect(run).toMatchObject({ state: 'PAUSED', reason: 'REASONING_REPORT_RECEIPT_LIMIT' });
  expect(f.issue().turn).toBeNull();
  f.engine.userResume({
    taskId: view.task.id,
    runId: run!.id,
    expectedRevision: view.task.revision,
  });
}

it.each(['read', 'partial', 'set-aside', 'revoke-before-dispatch'] as const)(
  'accounts for the actual parent input before accepting a long correction (%s)',
  (mode) => {
    const f = branchFixture(1000);
    try {
      const task = f.current().view.task;
      const key = { taskId: task.id, workUnitId: 'long-consumer-input' };
      const now = () => f.engine.userReasoningGet(key).unit;
      const send = (turn: ReturnType<typeof f.issue>, payload: unknown) =>
        f.settle(turn, payload as WorkProposal);
      f.engine.userReasoningStart({
        ...key,
        expectedRevision: task.revision,
        expectedOwnerEpoch: task.ownerEpoch,
        expectedRunId: null,
        question: '估计能否推广到白天？',
        maxCalls: 5,
        runPolicy: { maxSteps: 22 },
        execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1 },
      });
      send(f.issue(), {
        relation: 'START',
        affected: [],
        intent: {
          purpose: 'DIAGNOSE',
          stageGoal: 'EVALUATION',
          subject: '抽样时段',
          deliverable: '判断总体外推条件',
          requirements: ['核查取样时段'],
        },
      });
      const old = f.issue();
      f.engine.modelRelease({
        id: randomUUID(),
        taskId: task.id,
        ownerEpoch: task.ownerEpoch,
        operationId: old.execution!.operationId,
      });
      const source = '仅夜间采样。'.repeat(1010) + '记录尾部：排除重复编号 "甲" 🐼。';
      const id = randomUUID();
      f.engine.userReasoningControl({
        ...key,
        action: 'ANSWER',
        messageId: id,
        message: source,
        expectedEpoch: now().epoch,
        expectedRevision: now().revision,
        expectedAnswerDelivery: 'CONSUMER_UNREVIEWED',
      });
      f.finish(old, proposal());
      const receipt = {
        workUnitId: key.workUnitId,
        reportArtifactHash: now().dialogue!.reportArtifactHash!,
        decision: 'QUALIFIED' as const,
        refs: [],
        unreviewedInputIds: [id],
        reason: '按已给出的取样时段判断。',
      };
      const view = (turn: ReturnType<typeof f.issue>) =>
        contextParts({ prompt: turn.execution!.request.prompt }).packet.dialogueReports[0];
      const page = (turn: ReturnType<typeof f.issue>, offset: number) =>
        send(turn, {
          ...proposal('progress', '查阅取样记录的原文。'),
          readDialogueReport: {
            workUnitId: key.workUnitId,
            reportArtifactHash: receipt.reportArtifactHash,
            offset,
          },
        });
      const first = f.issue();
      expect(view(first).page.unreadInputIds).toEqual([id]);
      expect(view(first).report.supplements[0]).not.toContain('记录尾部');
      const index = view(first).page.supplementIndex[0];
      // Admission and an advertised directory supply no durable reading credit.
      expect(now().dialogue!.directed!.consumerInputRead!.inputs[0]!.ranges).toEqual([]);
      if (mode === 'revoke-before-dispatch') {
        const allocated = f.current().run!.stepsAllocated;
        setToolRuleLayer(f.store, task.id, {
          scope: 'TASK',
          expectedRevision: 0,
          text: 'deny project.read path sample.csv',
        });
        const release = () =>
          f.engine.modelRelease({
            id: randomUUID(),
            taskId: task.id,
            ownerEpoch: task.ownerEpoch,
            operationId: first.execution!.operationId,
          });
        expect(release().released).toBe(false);
        expect(release().released).toBe(false);
        expect(f.current().run!.stepsAllocated).toBe(allocated - 1);
        expect(
          f.engine.view(task.id).operations.find((o) => o.id === first.execution!.operationId),
        ).toMatchObject({ status: 'CANCELLED', actualCost: 0 });
        expect(now().state).toBe('STALE');
        expect(now().dialogue!.directed!.consumerInputRead!.inputs[0]!.ranges).toEqual([]);
        const fresh = f.issue();
        expect(
          contextParts({ prompt: fresh.execution!.request.prompt }).packet.dialogueReports,
        ).toBeUndefined();
        return;
      }
      send(first, { ...proposal(), dialogueUse: receipt });
      expect(now().dialogue!.deliveredTurnId).toBeUndefined();
      const afterPreview = now().dialogue!.directed!.consumerInputRead!.inputs[0]!.ranges;
      expect(afterPreview).toHaveLength(1);
      expect(afterPreview[0]![1]).toBeLessThan(index.end - index.start);
      let next = f.issue();
      const limitation = '当前只读到时段说明，尚不能确认中间记录是否含白天样本。';
      if (mode === 'partial') {
        send(next, {
          ...proposal(),
          dialogueUse: { ...receipt, partialInputIds: [id], partialInputNote: limitation },
        });
        expect(now().dialogue!.deliveredTurnId).toBeUndefined();
        resumeAfterReceiptLimit(f);
        next = f.issue();
        send(next, {
          ...proposal('candidate', limitation),
          dialogueUse: { ...receipt, partialInputIds: [id], partialInputNote: limitation },
        });
        expect(now().dialogue!.directed!.use?.partialInputIds).toEqual([id]);
      } else if (mode === 'set-aside') {
        send(next, {
          ...proposal('candidate', '暂缓本项外推。'),
          dialogueUse: { ...receipt, decision: 'SET_ASIDE' },
        });
      } else {
        page(next, index.end - 18);
        next = f.issue();
        expect(view(next).page.content).toContain('🐼');
        expect(view(next).page.unreadInputIds).toEqual([id]);
        send(next, { ...proposal(), dialogueUse: receipt });
        expect(now().dialogue!.deliveredTurnId).toBeUndefined();
        resumeAfterReceiptLimit(f);
        next = f.issue();
        page(next, index.start);
        next = f.issue();
        for (let i = 0; i < 5 && view(next).page.unreadInputIds.length; i++) {
          page(next, view(next).page.nextOffset);
          next = f.issue();
        }
        expect(view(next).page.unreadInputIds).toEqual([]);
        send(next, {
          ...proposal('candidate', '夜间记录不足以支持白天的外推，须另核白天样本。'),
          dialogueUse: receipt,
        });
        expect(now().dialogue!.directed!.consumerInputRead!.inputs[0]!.ranges).toEqual([
          [0, index.end - index.start],
        ]);
      }
      expect(now().dialogue!.deliveredTurnId).toBe(next.turn!.id);
    } finally {
      f.close();
    }
  },
  30_000,
);

it('returns the allocation for an admitted seat when shared-source permission changes before dispatch', () => {
  const f = branchFixture(1000);
  try {
    const t = f.current().view.task;
    const key = { taskId: t.id, workUnitId: 'seat-before-release' };
    f.engine.userReasoningStart({
      ...key,
      expectedOwnerEpoch: t.ownerEpoch,
      expectedRevision: t.revision,
      expectedRunId: null,
      question: '检查采样边界。',
      maxCalls: 9,
      runPolicy: { maxSteps: 14 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 2 },
    });
    const seat = f.issue();
    const before = f.engine.userReasoningGet(key);
    setToolRuleLayer(f.store, t.id, {
      scope: 'TASK',
      expectedRevision: 0,
      text: 'deny project.read path sample.csv',
    });
    const release = f.engine.modelRelease({
      id: randomUUID(),
      taskId: t.id,
      ownerEpoch: t.ownerEpoch,
      operationId: seat.execution!.operationId,
    });
    expect(release.released).toBe(false);
    const after = f.engine.userReasoningGet(key);
    expect(after.unit).toMatchObject({
      state: 'STALE',
      reason: 'SOURCE_CHANGED',
      callsAllocated: before.unit.callsAllocated - 1,
    });
    expect(after.usage).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
    expect(planArtifactRetention(f.store, f.artifacts).blockers).toEqual([]);
    expect(f.store.getRecord('reasoning-yield', seat.execution!.operationId)).toMatchObject({
      unusedAllocationReturned: true,
    });
  } finally {
    f.close();
  }
});

it.each(['openai', 'anthropic', 'gemini'] as const)(
  'uses only the addressed worker’s actual %s wire text for original coverage',
  (provider) => {
    const f = branchFixture();
    try {
      const unit = reasoningSidebarFixture('active').unit;
      const source = '保留完整时间窗。'.repeat(860) + '末条 🐼。';
      const report = DialogueReportSchema.parse({
        version: DirectedDialogueVersion,
        purpose: 'DIAGNOSE',
        question: '时间窗是否正确？',
        completion: 'LIMITED',
        limitReason: 'UNREVIEWED_INPUT',
        decisions: [],
        snapshots: [],
        points: [],
        replies: [],
        unresolved: [],
        nextSteps: [],
        supplements: [source],
        unreviewedInputs: [
          { id: 'human', artifactHash: f.artifacts.put(source).hash, supplementIndex: 0 },
        ],
      });
      const original = canonicalJson(report),
        hash = f.artifacts.put(original).hash;
      unit.consumer = { scopeId: 'owner', epoch: 1, premiseVersion: 'e'.repeat(64) };
      const dialogue = unit.dialogue!;
      dialogue.outcome = { kind: 'LIMITED', report };
      dialogue.reportArtifactHash = hash;
      dialogue.directed = {
        topicVersion: 1,
        decisions: [],
        invalidated: [],
        inputStart: 0,
        issuedTurnId: 'worker-turn',
        consumerInputRead: { reportArtifactHash: hash, inputs: [{ id: 'human', ranges: [] }] },
      };
      const packet = {
        taskId: unit.taskId,
        scopeId: 'owner',
        dialogueReports: [
          {
            workUnitId: unit.workUnitId,
            reportArtifactHash: hash,
            ...projectDirectedReport(report, original),
          },
        ],
      };
      const record = (payload: unknown, scopeId = 'owner') => {
        const request = buildNativeConversation({
          provider,
          prompt: JSON.stringify(payload),
          instructions: 'Read the current packet.',
          maxOutputTokens: 100,
          exchanges: [],
        });
        // The debugging copy holds the entire original, even when the network body has a preview.
        const requestArtifactHash = f.artifacts.put(
          canonicalJson({
            kind: 'model-text-request',
            taskId: unit.taskId,
            turnId: 'worker-turn',
            request: {
              ...request,
              prompt:
                'BEGIN_CLUSTER_PACKET\n' +
                JSON.stringify({
                  ...packet,
                  dialogueReports: [{ ...packet.dialogueReports[0], report }],
                }) +
                '\nEND_CLUSTER_PACKET',
            },
          }),
        ).hash;
        recordConsumerInputExposure(f.store, f.artifacts, unit, {
          id: 'worker-turn',
          taskId: unit.taskId,
          scopeId,
          requestArtifactHash,
        });
      };
      const coverage = () => dialogue.directed!.consumerInputRead!.inputs[0]!.ranges;
      record({ ...packet, scopeId: 'sibling' });
      record(packet, 'sibling');
      expect(coverage()).toEqual([]);
      record({ currentPacket: JSON.stringify(packet), retiredHistory: { notes: [source] } });
      expect(coverage()).toEqual([
        [0, JSON.stringify(Array.from(source).slice(0, 255).join('')).length - 1],
      ]);
      record({
        ...packet,
        dialogueReports: [
          { ...packet.dialogueReports[0], report, reportArtifactHash: 'c'.repeat(64) },
        ],
      });
      expect(coverage()[0]![1]).toBeLessThan(source.length);
      record({ ...packet, dialogueReports: [{ ...packet.dialogueReports[0], report }] });
      expect(coverage()).toEqual([[0, JSON.stringify(source).length]]);
    } finally {
      f.close();
    }
  },
);
