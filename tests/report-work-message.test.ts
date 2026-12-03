import { afterEach, expect, it } from 'vitest';
import type { UserMessageRecord, WorkProposal } from '../packages/contracts/src/user-task.js';
import { readSessionRunEvents, readSessionRunResult } from '../packages/kernel/src/session-read.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { replayRouting, replaySpeech } from './helpers/discussion-replay.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));

function reportTask() {
  const f = branchFixture(1800, true);
  fixtures.push(f);
  f.start(f.taskId, 28);
  const question = '核实共享容量的限制。',
    view = f.current();
  f.engine.userReasoningStart({
    taskId: f.taskId,
    workUnitId: 'check',
    expectedRevision: view.view.task.revision,
    expectedOwnerEpoch: view.view.task.ownerEpoch,
    expectedRunId: view.run!.id,
    question,
    maxCalls: 16,
    execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1, dependsOnResult: true },
  });
  f.settle(f.issue(), replayRouting('DIAGNOSE') as unknown as WorkProposal);
  for (let i = 0; i < 4; i++) {
    const step = f.issue();
    const packet = JSON.parse(step.execution!.request.prompt.split('\n').at(-1)!);
    expect(step.turn?.reasoning?.dialogue?.position).toBe(i + 1);
    f.settle(step, replaySpeech(packet, '需要独立资源。') as unknown as WorkProposal);
  }
  return f;
}

it.each([false, true])(
  'keeps report actions auditable and out of answers (historical visibility %s)',
  (historical) => {
    const f = reportTask(),
      step = f.issue();
    expect(step.turn!.dialogueReportWorkUnitId).toBe('check');
    const narration = '尚未正式交付的内部工具草稿。';
    f.settle(step, {
      ...proposal('tool', narration),
      tool: {
        name: 'objects.read',
        arguments: {
          objectId: 'unavailable',
          version: 'a'.repeat(64),
          offsetBytes: 0,
          maxBytes: 128,
        },
      },
    });
    const page = f.current();
    const card = page.messages.find((m) => m.turnId === step.turn!.id)!;
    const record = f.store.getRecord<UserMessageRecord>('user-message', card.id)!;
    expect(record).toMatchObject({ kind: 'tool', internal: true });
    expect(f.artifacts.read(record.artifactHash).toString()).toBe(narration);
    if (historical) {
      const { internal: _, ...old } = record;
      f.store.putRecord('user-message', old.id, old);
    }
    expect(f.current().messages.find((m) => m.id === card.id)).toMatchObject({
      kind: 'tool',
      internal: true,
      excerpt: '',
    });
    const ref = { taskId: f.taskId, runId: step.turn!.runId };
    const events = () => readSessionRunEvents(f.store, f.artifacts, { ...ref, after: 0 }).events;
    expect(events().filter((e) => e.type === 'message')).toEqual([]);
    const result = readSessionRunResult(f.store, f.artifacts, ref);
    expect(result.lastMessage).toBeNull();
    expect(result.timing!.firstAnswerTextAt).toBeNull();
    expect(f.current().toolRequests.some((r) => r.sourceTurnId === step.turn!.id)).toBe(true);
    expect(f.release().released).toBe(false);
    expect(f.current().run?.reason).toBe('TOOL_POLICY_DENIED');
    expect(f.current().toolRequests.find((r) => r.sourceTurnId === step.turn!.id)).toMatchObject({
      state: 'FAILED',
      call: { name: 'objects.read' },
    });
  },
);

it('retains a real question after withholding report progress', () => {
  const f = reportTask(),
    next = f.issue();
  expect(next.turn!.dialogueReportWorkUnitId).toBe('check');
  const ref = { taskId: f.taskId, runId: next.turn!.runId };
  const events = () => readSessionRunEvents(f.store, f.artifacts, { ...ref, after: 0 }).events;
  f.settle(next, proposal('progress', '尚未交付的下一步草稿。'));
  expect(f.current().messages.find((m) => m.turnId === next.turn!.id)).toMatchObject({
    kind: 'progress',
    internal: true,
    excerpt: '',
  });
  expect(events().filter((e) => e.type === 'message')).toEqual([]);
  const ask = f.issue(),
    question = '请确认哪个容量限制适用？';
  f.settle(ask, proposal('needs_input', question));
  expect(readSessionRunResult(f.store, f.artifacts, ref).lastMessage?.text).toBe(question);
  expect(
    events()
      .filter((e) => e.type === 'message')
      .map((e) => e.message.text),
  ).toEqual([question]);
});
