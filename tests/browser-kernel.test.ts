import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  UserTaskView,
  UserNextTurnResult,
  UserToolNextResult,
} from '../packages/contracts/src/user-task.js';
import type { TaskView } from '../packages/kernel/src/engine.js';
import { Store, StreamSpool } from '../packages/storage/src/index.js';
import { BrowserGrantAuthority } from '../packages/kernel/src/browser-state.js';
import type { BrowserToolDescriptor } from '../packages/contracts/src/browser.js';

const roots: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-browser-kernel-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const hash = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');
async function mutate(client: KernelClient, kind: string, input: unknown) {
  return (
    await client.request<{ result: TaskView }>('control.user' + kind, {
      id: randomUUID(),
      hash: hash({ kind, input }),
      input,
    })
  ).result;
}
async function state(client: KernelClient, taskId: string) {
  return client.request<UserTaskView>('control.userTask', { taskId });
}
async function modelTurn(client: KernelClient, taskId: string) {
  const current = await state(client, taskId);
  const turn = await client.request<UserNextTurnResult>('user.nextTurn', {
    id: randomUUID(),
    taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    runId: current.run!.id,
  });
  await client.request('model.release', {
    id: randomUUID(),
    taskId,
    ownerEpoch: turn.view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
  });
  return turn;
}
async function modelResult(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  turn: UserNextTurnResult,
  tool: unknown,
) {
  const writer = StreamSpool.create(dataDir, turn.turn!.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  writer.append({
    type: 'model-request',
    version: 1,
    operationId: turn.turn!.operationId,
    taskId,
    requestArtifactHash: turn.execution!.requestArtifactHash,
    priceProfileHash: turn.execution!.priceProfileHash,
  });
  const output = {
    version: 1,
    kind: 'tool',
    message: 'Open the approved page',
    frontier: { summary: 'Inspect the page', nextSteps: [], unresolved: [] },
    tool,
  };
  writer.append({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: {
        id: 'r',
        status: 'completed',
        model: 'test-model',
        service_tier: 'default',
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 4,
          total_tokens: 14,
        },
        output: [
          { type: 'message', content: [{ type: 'output_text', text: canonicalJson(output) }] },
        ],
      },
    },
  });
  const stream = writer.seal({ state: 'completed' }).artifact!;
  const current = await state(client, taskId);
  return client.request<TaskView>('model.result', {
    id: randomUUID(),
    taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
    streamArtifactHash: stream.hash,
  });
}
async function nextTool(client: KernelClient, taskId: string) {
  const current = await state(client, taskId);
  return client.request<UserToolNextResult>('user.toolNext', {
    id: randomUUID(),
    taskId,
    ownerEpoch: current.view.task.ownerEpoch,
  });
}
async function setupTask(full: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-browser-kernel-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  await client.request('connection.save', {
    expectedRevision: null,
    record: {
      id: 'connection',
      label: 'Synthetic',
      provider: 'openai',
      model: 'test-model',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    },
  });
  const rate = { numerator: 1000000, denominator: 1 };
  const input = {
    mode: 'general',
    goal: 'Open a page and report its title.',
    connectionId: 'connection',
    connectionRevision: 1,
    budgetMicroUsd: 1000000,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'synthetic',
      revision: 1,
      provider: 'openai',
      model: 'test-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 1000,
      provenance: { kind: 'user-configured', reference: 'Synthetic test price' },
    },
  };
  const taskId = randomUUID();
  let view = (
    await client.request<{ result: TaskView }>('control.userCreate', {
      id: randomUUID(),
      hash: hash(input),
      taskId,
      input,
    })
  ).result;
  view = await mutate(client, 'Start', {
    taskId,
    expectedRevision: view.task.revision,
    maxSteps: 2,
  });
  if (full) {
    const permission = await client.request<{ revision: number }>('control.userPermission', {
      taskId,
    });
    await client.request('control.userSetPermission', {
      id: randomUUID(),
      hash: hash({ taskId, permission: permission.revision }),
      input: {
        taskId,
        expectedRevision: permission.revision,
        mode: 'full',
        confirmed: true,
      },
    });
  }
  return { client, dataDir, taskId };
}
async function proposeOpen(
  client: KernelClient,
  dataDir: string,
  taskId: string,
): Promise<UserToolNextResult> {
  const turn = await modelTurn(client, taskId);
  await modelResult(client, dataDir, taskId, turn, {
    name: 'browser.control',
    arguments: { command: 'open', url: 'https://example.com' },
  });
  return nextTool(client, taskId);
}
async function settle(client: KernelClient, taskId: string, released: UserToolNextResult) {
  const descriptor = released.descriptor as BrowserToolDescriptor;
  const result = {
    status: 'OK',
    command: 'open',
    tabId: null,
    url: 'https://example.com',
    title: 'Example',
    text: 'url=https://example.com',
    truncated: false,
    screenshotPath: null,
    bytes: 24,
    scannedBytes: 0,
    elapsedMs: 5,
    message: null,
  };
  const resultArtifact = await client.putArtifact(canonicalJson(result));
  const receipt = await client.putArtifact(
    canonicalJson({
      version: 1,
      requestId: descriptor.requestId,
      attemptId: descriptor.attemptId,
      argsHash: descriptor.argsHash,
      executorVersion: 'browser-v1',
      resultArtifactHash: resultArtifact.hash,
    }),
  );
  const current = await state(client, taskId);
  await client.request('user.toolResult', {
    id: randomUUID(),
    taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    requestId: released.request!.id,
    receiptArtifactHash: receipt.hash,
  });
}

async function decideOrigin(
  client: KernelClient,
  taskId: string,
  decision: 'APPROVE' | 'DENY' = 'APPROVE',
  reason = '',
) {
  const approvals = await client.request<{
    policy: { revision: number };
    requests: Array<{ id: string; status: string }>;
  }>('control.userApprovals', { taskId });
  const pending = approvals.requests.find((request) => request.status === 'PENDING');
  expect(pending).toBeDefined();
  await client.request('control.userApprovalDecide', {
    id: randomUUID(),
    hash: hash({ approval: pending!.id }),
    input: {
      taskId,
      approvalId: pending!.id,
      expectedPolicyRevision: approvals.policy.revision,
      decision,
      reason,
    },
  });
  return nextTool(client, taskId);
}

describe('browser tool kernel path', () => {
  it('requires an origin approval even under a full preset and settles its host receipt', async () => {
    const { client, dataDir, taskId } = await setupTask(true);
    const paused = await proposeOpen(client, dataDir, taskId);
    expect(paused.released).toBe(false);
    const released = await decideOrigin(client, taskId);
    expect(released.released).toBe(true);
    const descriptor = released.descriptor as BrowserToolDescriptor;
    expect(descriptor.browser.origins).toEqual(['https://example.com']);
    await settle(client, taskId, released);
    // The next turn must accept the settled browser result as a required
    // observation even though it has no project or workspace identity.
    const next = await modelTurn(client, taskId);
    expect(next.turn).toBeTruthy();
    const inspect = new Store(dataDir);
    try {
      const request = inspect.getRecord<{ state: string; resultStatus: string }>(
        'user-tool-request',
        released.request!.id,
      );
      expect(request?.state).toBe('SUCCEEDED');
      expect(request?.resultStatus).toBe('OK');
      expect(new BrowserGrantAuthority(inspect).get(taskId)?.origins).toEqual([
        'https://example.com',
      ]);
    } finally {
      inspect.close();
    }
    expect((await state(client, taskId)).totalTools).toBe(0);
  });

  it('passes the reason for a denied origin to the next model turn without opening it', async () => {
    const { client, dataDir, taskId } = await setupTask(false);
    await proposeOpen(client, dataDir, taskId);
    const feedback = '请使用项目中的离线文档。';
    const denied = await decideOrigin(client, taskId, 'DENY', feedback);
    expect(denied.released).toBe(false);
    expect(denied.request?.state).toBe('FAILED');
    const next = await modelTurn(client, taskId);
    expect(JSON.stringify(next.execution!.request)).toContain(feedback);
  });

  it('pauses for approval by default and releases after the user approves the origin', async () => {
    const { client, dataDir, taskId } = await setupTask(false);
    const paused = await proposeOpen(client, dataDir, taskId);
    expect(paused.released).toBe(false);
    expect(paused.request?.state).toBe('QUEUED');
    const released = await decideOrigin(client, taskId);
    expect(released.released).toBe(true);
    const descriptor = released.descriptor as BrowserToolDescriptor;
    expect(descriptor.browser.origins).toEqual(['https://example.com']);
    const inspect = new Store(dataDir);
    try {
      expect(new BrowserGrantAuthority(inspect).get(taskId)?.origins).toEqual([
        'https://example.com',
      ]);
    } finally {
      inspect.close();
    }
  });
});
