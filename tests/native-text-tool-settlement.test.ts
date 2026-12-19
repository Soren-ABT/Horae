import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ModelRequests } from '../packages/kernel/src/worker-endpoints/model.js';
import { recoveryNotices } from '../packages/kernel/src/tool-recovery.js';
import { StreamSpool } from '../packages/storage/src/index.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

type Fixture = ReturnType<typeof branchFixture>;

async function finishText(env: Fixture, issued: ReturnType<Fixture['issue']>, text: string) {
  const execution = issued.execution!;
  const operationId = execution.operationId;
  const binding = { taskId: env.taskId, operationId, ownerEpoch: issued.view.task.ownerEpoch };
  env.engine.modelRelease({ id: randomUUID(), ...binding });
  const spool = StreamSpool.create(env.directory, operationId);
  spool.append({
    type: 'model-request',
    version: 1,
    operationId,
    taskId: env.taskId,
    requestArtifactHash: execution.requestArtifactHash,
    priceProfileHash: execution.priceProfileHash,
  });
  spool.append({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: {
        id: 'offline-response',
        status: 'completed',
        model: 'offline-model',
        service_tier: 'default',
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 90,
          total_tokens: 100,
        },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
      },
    },
  });
  const stream = spool.seal({ state: 'completed' }).artifact!;
  await ModelRequests['model.result'](
    {
      ...env,
      dataDir: env.directory,
      controlReceipt: () => ({ found: false }),
      modelTaskPlan: () => null,
    },
    { id: randomUUID(), ...binding, streamArtifactHash: stream.hash },
  );
  return env.current();
}

it('regenerates a misplaced native STOP once without dispatching, recording or replaying an edit', async () => {
  const env = branchFixture(500, true);
  try {
    addBranchProject(env);
    env.engine.userEnableWorkspace({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
    });
    env.start();
    const revision = env.current().workspace!.revisionHash;
    const wire = JSON.stringify({
      ...proposal('tool', '我先创建文件。'),
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: revision,
          edits: [{ op: 'create', path: 'bait.tex', expectedHash: null, content: 'PRIVATE_BAIT' }],
        },
      },
    });
    const initial = env.issue();
    expect(JSON.stringify(initial.execution!.request.native)).toContain('workspace_edit');
    const first = await finishText(env, initial, wire);
    expect(first.run?.state).toBe('ACTIVE');
    expect(first.messages.at(-1)?.excerpt).toBe(recoveryNotices.protocol);
    expect(first.toolRequests).toEqual([]);
    const next = env.issue();
    const prompt = JSON.stringify(next.execution!.request);
    expect(prompt).toContain('TOOL_RECOVERY');
    expect(prompt).not.toMatch(/PRIVATE_BAIT|bait\.tex|function_call_output/);
    const stopped = await finishText(env, next, wire);
    expect(stopped.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_TOOL_PROTOCOL_ERROR' });
    expect(stopped.workspace?.revisionHash).toBe(revision);
    expect(stopped.toolRequests).toEqual([]);
    expect(JSON.stringify(stopped.messages)).not.toMatch(/PRIVATE_BAIT|bait\.tex/);
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('commits an explicit native JSON teaching example verbatim, without a retry or dispatch', async () => {
  const env = branchFixture(500, true);
  try {
    env.start();
    const wire = JSON.stringify({
      ...proposal('tool', '我会先读取文件。'),
      tool: { name: 'workspace.list', arguments: { cursor: 0, limit: 10 } },
    });
    const text = ['\x60\x60\x60json', wire, '\x60\x60\x60'].join('\n');
    const answer = await finishText(env, env.issue(), text);
    expect(answer.run?.reason).toBe('DELIVERED');
    expect(answer.messages.at(-1)).toMatchObject({ kind: 'answer', excerpt: text });
    expect(answer.toolRequests).toEqual([]);
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('requests one fresh proposal when a file promise has no receipt, then stops unverified', async () => {
  const env = branchFixture(
    500,
    true,
    'general',
    '请新建 notes.md，不要改动其他文件。请实际保存。',
  );
  try {
    addBranchProject(env);
    env.engine.userEnableWorkspace({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
    });
    env.start();
    const revision = env.current().workspace!.revisionHash;
    const pending = await finishText(env, env.issue(), '我会创建 notes.md。');
    expect(pending.run?.state).toBe('ACTIVE');
    expect(pending.toolRequests).toHaveLength(0);
    const next = env.issue();
    expect(JSON.stringify(next.execution!.request)).toContain('FILE_DELIVERY_CHECK');
    const stopped = await finishText(env, next, '已创建 notes.md。');
    expect(stopped.run).toMatchObject({ state: 'STOPPED', reason: 'FILE_DELIVERY_UNVERIFIED' });
    expect(stopped.messages.at(-1)?.excerpt).toContain('未确认');
    expect(stopped.workspace?.revisionHash).toBe(revision);
    expect(stopped.toolRequests).toHaveLength(0);
  } finally {
    env.artifacts.close();
    env.close();
  }
});
