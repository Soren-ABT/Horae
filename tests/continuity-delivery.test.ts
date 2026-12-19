import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { fileRequirements, reportsDelivery } from '../packages/kernel/src/file-requirements.js';
import {
  checkNativeReceipt,
  recordNativeCalls,
  replayNativeCalls,
  rootRequestId,
  scopedRequestId,
} from '../packages/kernel/src/native-call-plan.js';
import { nativeToolProposal } from '../packages/kernel/src/native-tool-proposal.js';
import { completedNativeItems } from '../packages/providers/src/native-conversation.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

it('binds a rejected first read and remaining calls by original wire index after serialize/reload', () => {
  const output = ['{"wrong":1}', '{}', '{"limit":3}'].map((args, i) => ({
    type: 'function_call',
    call_id: 'c' + i,
    name: 'workspace_list',
    arguments: args,
  }));
  const batch = completedNativeItems('openai', [
    {
      type: 'native',
      provider: 'openai',
      raw: { type: 'response.completed', response: { output } },
    },
  ]);
  const grants = ['workspace.list'];
  const parsed = nativeToolProposal(batch, undefined, false, grants);
  expect(parsed?.kind).toBe('tool');
  const saved = recordNativeCalls(batch, parsed, 'operation', grants);
  const plan = JSON.parse(canonicalJson(saved.callPlan));
  expect(replayNativeCalls(plan, batch, 'operation')).toMatchObject([
    {
      wireIndex: 0,
      callId: batch.calls[0]!.id,
      rejection: expect.stringContaining('INVALID_ARGUMENTS'),
    },
    { wireIndex: 1, callId: batch.calls[1]!.id, batchIndex: 0 },
    { wireIndex: 2, callId: batch.calls[2]!.id, batchIndex: 1 },
  ]);
  expect(replayNativeCalls(undefined, batch, 'operation')).toBeUndefined();
  expect(() => replayNativeCalls(plan, batch, 'different')).toThrow();
  expect(() =>
    replayNativeCalls(plan, { ...batch, calls: batch.calls.slice().reverse() }, 'operation'),
  ).toThrow();
  expect(() =>
    replayNativeCalls({ ...plan, entries: plan.entries.slice(1) }, batch, 'operation'),
  ).toThrow();
  const id = rootRequestId('operation', 0);
  const request = {
    id,
    taskId: 'task',
    sourceTurnId: 'turn',
    sourceOperationId: 'operation',
    batchIndex: 0,
    call: parsed!.tool!,
    argsHash: plan.entries[1].argsHash,
  } as UserToolRequest;
  const verify = (r: UserToolRequest) =>
    checkNativeReceipt(
      r,
      id,
      'task',
      { turnId: 'turn', operationId: 'operation' },
      0,
      request.argsHash,
    );
  expect(() => verify(request)).not.toThrow();
  for (const changed of [
    { taskId: 'x' },
    { sourceOperationId: 'x' },
    { sourceTurnId: 'x' },
    { batchIndex: 1 },
    { id: scopedRequestId('turn', 0) },
    { argsHash: 'x' },
    { call: parsed!.toolBatch![0]! },
  ])
    expect(() => verify({ ...request, ...changed })).toThrow();
  expect(scopedRequestId('turn', 1)).not.toBe(scopedRequestId('turn', 0));
  expect(() =>
    replayNativeCalls(
      { ...plan, entries: [plan.entries[0], plan.entries[2], plan.entries[1]] },
      batch,
      'operation',
    ),
  ).toThrow();
});

it.each([
  ['创建 a.md、docs/乙.txt，并保存 a.md。', ['a.md', 'docs/乙.txt']],
  ['Create "guide.md" and "src/a.ts".', ['guide.md', 'src/a.ts']],
  ['新建 a.md，然后新建 b.md，内容为“参考 x.md”。', ['a.md', 'b.md']],
  ['Create ./guide.md from sample.txt', ['guide.md']],
  ['新建独立文件', []],
] as const)('tracks all distinct relative output paths for %s', (q, paths) => {
  expect(fileRequirements(q)?.paths).toEqual(paths);
});
it('skips examples, quoted text, unsafe paths and negative answers', () => {
  for (const q of [
    '> Create evil.md',
    '~~~json\nCreate evil.md\n~~~',
    '只读模式，请创建 a.md',
    '不要实际创建 a.txt',
    '如何创建 a.md',
    'Create ../a.md',
    'Create C:/x.md',
    'Create /etc/test.md',
    'Create https://t.com/a.txt',
    'Create nul.txt',
    'Do not create result.md',
    'Explain how to create notes.md.',
  ])
    expect(fileRequirements(q), q).toBeUndefined();
  for (const a of [
    '未完成',
    '无法写入',
    '还没保存',
    'I could not write the file.',
    '我会创建吗？',
    'Do you want this saved?',
  ])
    expect(reportsDelivery(a), a).toBe(false);
  for (const a of [
    'Done.',
    'All files were created.',
    '已完成。',
    '文件已保存',
    'a.md 已创建。',
    '我会创建文件',
  ])
    expect(reportsDelivery(a), a).toBe(true);
  expect(fileRequirements('请创建 a.md，内容精确为“夏日”。')?.expected).toBe(
    createHash('sha256').update('夏日').digest('hex'),
  );
});

it.each([true, false])(
  'asks for missing access without granting or writing (native %s)',
  (native) => {
    const env = branchFixture(500, native, 'general', 'Create draft.md');
    try {
      env.start();
      env.settle(env.issue(), proposal('candidate', 'Done.'));
      expect(env.current().run?.reason).toBe('NEEDS_INPUT');
      expect(env.store.getRecord('user-question', env.taskId)).toMatchObject({
        question: { options: [{ id: 'workspace_access' }, { id: 'keep_read_only' }] },
      });
      expect(env.current().workspace).toBeFalsy();
      expect(env.current().toolRequests).toEqual([]);
    } finally {
      env.artifacts.close();
      env.close();
    }
  },
);

it.each([true, false])(
  'keeps multi-file progress in the current packet after a false short completion (native %s)',
  (native) => {
    const env = branchFixture(500, native, 'general', '请创建 first.md 和 second.md。');
    try {
      addBranchProject(env);
      env.engine.userEnableWorkspace({
        taskId: env.taskId,
        expectedRevision: env.engine.view(env.taskId).task.revision,
      });
      env.start();
      const first = env.issue();
      const packet = (s: string) =>
        JSON.parse(s.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!);
      const progress = packet(first.execution!.request.prompt).deliveryProgress;
      expect(progress.targets).toEqual(
        ['first.md', 'second.md'].map((path) => ({ path, state: 'unverified' })),
      );
      env.settle(first, proposal('candidate', '完成了。'));
      expect(env.current().run?.state).toBe('ACTIVE');
      const second = env.issue();
      expect(packet(second.execution!.request.prompt).deliveryProgress).toEqual(progress);
      env.settle(second, proposal('candidate', '已完成。'));
      expect(env.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
    } finally {
      env.artifacts.close();
      env.close();
    }
  },
);

it.each([true, false])(
  'rejects an out-of-scope edit before queueing either write (native %s)',
  (native) => {
    const env = branchFixture(
      500,
      native,
      'general',
      native
        ? '请在当前项目根目录新建 cnn.md，内容必须精确为“摘要”，不要改动其他文件。请实际保存。'
        : 'Create cnn.md. Do not modify any other files.',
    );
    try {
      addBranchProject(env);
      env.engine.userEnableWorkspace({
        taskId: env.taskId,
        expectedRevision: env.engine.view(env.taskId).task.revision,
      });
      env.start();
      const revision = env.current().workspace!.revisionHash;
      const write = (path: string) => ({
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: revision,
          edits: [{ op: 'create' as const, path, expectedHash: null, content: '摘要' }],
        },
      });
      const first = env.issue();
      expect(first.execution!.request.prompt).toContain('"exclusivePaths":true');
      env.settle(first, {
        ...proposal('tool', 'Save the draft.'),
        tool: write('cnn.md'),
        toolBatch: [write('wrong.md')],
      });
      const pending = env.current();
      expect(pending.toolRequests.map((r) => r.reason)).toEqual([
        'FILE_OUTSIDE_REQUESTED_TARGETS',
        'FILE_OUTSIDE_REQUESTED_TARGETS',
      ]);
      expect(
        pending.toolRequests.every(
          (r) => r.state === 'FAILED' && !r.attemptId && !r.receiptArtifactHash,
        ),
      ).toBe(true);
      expect(pending.workspace?.revisionHash).toEqual(revision);
    } finally {
      env.artifacts.close();
      env.close();
    }
  },
);

it('never treats a non-exclusive create or a code sample as a closed path list', () => {
  expect(
    fileRequirements('Create cnn.md and add supporting files.')?.exclusivePaths,
  ).toBeUndefined();
  expect(fileRequirements('不要新建 cnn.md，不要改动其他文件。')).toBeUndefined();
  expect(
    fileRequirements('Create cnn.md.\n~~~\nDo not change any other files\n~~~')?.exclusivePaths,
  ).toBeUndefined();
});
