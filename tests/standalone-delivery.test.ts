import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { UserToolReceiptSchema } from '../packages/contracts/src/user-task.js';
import { executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

type Env = ReturnType<typeof branchFixture>;
const path = 'notes/论文.tex';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const create = (dest = path, content = '正文') => ({
  op: 'create' as const,
  path: dest,
  expectedHash: null,
  content,
});
const append = { op: 'append' as const, path, expectedHash: hash('正文'), content: '结束' };

function submit(
  e: Env,
  turn: ReturnType<Env['issue']>,
  edits: (ReturnType<typeof create> | typeof append)[],
) {
  e.settle(turn, {
    ...proposal('tool', 'Writing.'),
    tool: {
      name: 'workspace.edit',
      arguments: { expectedRevisionHash: e.current().workspace!.revisionHash, edits },
    },
  });
}
function complete(e: Env, name: 'workspace.edit' | 'workspace.read' = 'workspace.edit') {
  const { taskId } = e;
  let issued = e.release();
  if (!issued.released) {
    const list = e.engine.userApprovalList({ taskId });
    expect(list.pendingCount).toBe(1);
    e.engine.userApprovalDecide({
      taskId,
      approvalId: list.requests.at(-1)!.id,
      expectedPolicyRevision: list.policy.revision,
      decision: 'APPROVE',
      reason: 'Allow one edit.',
    });
    issued = e.release();
  }
  expect(issued.released).toBe(true);
  const r = issued.request!;
  if (r.call.name !== name) throw Error('unexpected tool');
  const workspace = e.current().workspace!;
  const result = executeWorkspaceTool(e.directory, workspace.revisionHash, r.call);
  const resultArtifactHash = e.artifacts.put(canonicalJson(result)).hash;
  const receipt = UserToolReceiptSchema.parse({
    version: 1,
    requestId: r.id,
    attemptId: r.attemptId,
    argsHash: r.argsHash,
    snapshotId: r.snapshotId,
    manifestHash: r.manifestHash,
    resultArtifactHash,
    executorVersion: 'workspace-v1',
    workspaceId: workspace.id,
    revisionHash: workspace.revisionHash,
  });
  e.engine.userToolResult({
    id: randomUUID(),
    taskId,
    ownerEpoch: e.current().view.task.ownerEpoch,
    requestId: r.id,
    receiptArtifactHash: e.artifacts.put(canonicalJson(receipt)).hash,
  });
  expect(e.current().toolRequests.at(-1)).toMatchObject({ state: 'SUCCEEDED', resultStatus: 'OK' });
}
function run(goal: string, work: (e: Env) => void, files: Record<string, string> = {}) {
  const e = branchFixture(500, true, 'coding', goal);
  try {
    addBranchProject(e, files);
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
    });
    e.start();
    work(e);
  } finally {
    e.artifacts.close();
    e.close();
  }
}
function packet(next: ReturnType<Env['issue']>) {
  const prompt = next.execution!.request.prompt;
  return JSON.parse(prompt.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!)
    .deliveryProgress;
}
it.each([
  '创建独立文件，内容精确为“正文结束”。不要改动其他文件。',
  'Create a new file, content exactly "正文结束".',
])(
  'binds the first verified prefix to one unnamed output, across an explicit resume (%s)',
  (goal) => {
    run(goal, (e) => {
      const first = e.issue();
      expect(packet(first).targets).toEqual([{ path: null, state: 'unverified' }]);
      submit(e, first, [create()]);
      complete(e);
      const partial = e.issue();
      expect(packet(partial).targets).toEqual([
        { path, state: 'content_mismatch', appendOnly: true },
      ]);
      e.settle(partial, proposal('candidate', 'Done.'));
      expect(e.current().run!.state).toBe('ACTIVE');
      e.settle(e.issue(), proposal('candidate', 'Done.'));
      expect(e.current().run!.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      e.engine.userAppend({
        taskId: e.taskId,
        expectedRevision: e.current().view.task.revision,
        message: '继续',
      });
      e.start();
      const continued = e.issue();
      expect(continued.execution!.request.prompt).toContain('FILE_DELIVERY_CHECK');
      expect(packet(continued).targets).toEqual([
        { path, state: 'content_mismatch', appendOnly: true },
      ]);
      submit(e, continued, [create('another.md', '正文结束')]);
      expect(e.current().toolRequests.at(-1)).toMatchObject({
        state: 'FAILED',
        reason: 'FILE_OUTSIDE_REQUESTED_TARGETS',
        attempt: 0,
      });
      submit(e, e.issue(), [append]);
      complete(e);
      const done = e.issue();
      expect(packet(done).targets).toEqual([{ path, state: 'confirmed' }]);
      e.settle(done, proposal('candidate', 'Done.'));
      expect(e.current().run!.reason).toBe('DELIVERED');
      expect(e.current().workspace!.sequence).toBe(2);
    });
  },
);
it.each(['请创建一个独立文件，不要改动其他文件。', 'Create a file, content exactly "正文".'])(
  'preflights the entire first batch when only one standalone output is allowed (%s)',
  (goal) => {
    run(goal, (e) => {
      submit(e, e.issue(), [create(), create('other.md')]);
      expect(e.current().toolRequests.at(-1)).toMatchObject({
        state: 'FAILED',
        reason: 'FILE_OUTSIDE_REQUESTED_TARGETS',
        attempt: 0,
      });
      submit(e, e.issue(), [create()]);
      expect(e.current().toolRequests.at(-1)).toMatchObject({ state: 'QUEUED', attempt: 0 });
    });
  },
);

const copyGoal =
  '请先读取 source.md，再创建 copy.md，逐字复制 source.md 的完整内容，保留末尾换行。不要改动其他文件。';
const copy = { op: 'copy' as const, path: 'copy.md', sourcePath: 'source.md', expectedHash: null };
function readSource(e: Env) {
  const first = e.issue();
  expect(first.execution!.request.prompt).not.toContain('"const":"copy"');
  e.settle(first, {
    ...proposal('tool', 'Read'),
    tool: {
      name: 'workspace.read',
      arguments: { path: 'source.md', offsetBytes: 0, maxBytes: 1024 },
    },
  });
  complete(e, 'workspace.read');
}
it.each(['\uFEFF一\r\n二\n末尾\n', '', 'keep\r\n\r\n'])(
  'creates one byte-exact file from verified read %j',
  (body) => {
    run(
      copyGoal,
      (e) => {
        readSource(e);
        const issued = e.issue();
        expect(packet(issued)).toMatchObject({
          exactContentRequired: true,
          targets: [{ path: copy.path, state: 'unverified' }],
        });
        expect(issued.execution!.request.prompt).toContain('"const":"copy"');
        e.settle(issued, {
          ...proposal('tool', 'Copy'),
          tool: {
            name: 'workspace.edit',
            arguments: { expectedRevisionHash: e.current().workspace!.revisionHash, edits: [copy] },
          },
        });
        expect(e.current().toolRequests.at(-1)).toMatchObject({ state: 'QUEUED' });
        complete(e);
        const result = JSON.parse(
          e.artifacts.read(e.current().toolRequests.at(-1)!.resultArtifactHash!).toString('utf8'),
        );
        expect(result).toMatchObject({
          scannedBytes: Buffer.byteLength(body),
          payload: {
            writtenBytes: Buffer.byteLength(body),
            changes: [{ path: copy.path, beforeHash: null, afterHash: hash(body) }],
          },
        });
        const final = e.issue();
        expect(packet(final).targets).toEqual([{ path: copy.path, state: 'confirmed' }]);
        e.settle(final, proposal('candidate', '已创建 copy.md。'));
        expect(e.current().run!.reason).toBe('DELIVERED');
      },
      { 'source.md': body },
    );
  },
);
it.each(['before', 'substitute', 'occupied'] as const)(
  'rejects an unverified copy without an execution (%s)',
  (scenario) => {
    run(
      copyGoal,
      (e) => {
        if (scenario !== 'before') readSource(e);
        const issued = e.issue();
        e.settle(issued, {
          ...proposal('tool', 'Copy'),
          tool: {
            name: 'workspace.edit',
            arguments: {
              expectedRevisionHash: e.current().workspace!.revisionHash,
              edits: [scenario === 'substitute' ? { ...copy, sourcePath: 'facts.txt' } : copy],
            },
          },
        });
        const requests = e.current().toolRequests.filter((r) => r.call.name === 'workspace.edit');
        expect(requests.every((r) => r.state === 'FAILED' && !r.attemptId)).toBe(true);
        expect(e.current().workspace!.sequence).toBe(0);
      },
      { 'source.md': 'one\n', ...(scenario === 'occupied' ? { 'copy.md': 'two' } : {}) },
    );
  },
);
