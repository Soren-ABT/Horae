import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient, command } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  UserTaskView,
  UserNextTurnResult,
  UserToolNextResult,
} from '../packages/contracts/src/user-task.js';
import type { ProjectToolCall, ProjectSnapshotSummary } from '../packages/contracts/src/project.js';
import type { TaskView } from '../packages/kernel/src/engine.js';
import { executeProjectTool } from '../packages/projects/src/index.js';
import { StreamSpool, openStore } from '../packages/storage/src/index.js';
const roots: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-tools-kernel-')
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
async function setup(
  bound = true,
  maxSteps = 1,
  fileContent = 'export const value = 7;\n// exact immutable evidence\n',
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-tools-kernel-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const file = await client.putArtifact(fileContent);
  const createdAt = new Date().toISOString(),
    manifest = {
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'src/main.ts', artifactHash: file.hash, size: file.size }],
      totalBytes: file.size,
      excludedCount: 1,
      partial: true,
      exclusions: [{ reason: 'DEFAULT_EXCLUSION', count: 1 }],
    };
  const artifact = await client.putArtifact(canonicalJson(manifest));
  const summary: ProjectSnapshotSummary = {
    id: 'snapshot',
    label: 'Test snapshot',
    manifestHash: artifact.hash,
    createdAt,
    fileCount: 1,
    totalBytes: file.size,
    excludedCount: 1,
    partial: true,
    policyVersion: 'project-readonly-v1',
  };
  await client.request('control.projectRegister', {
    id: randomUUID(),
    hash: hash(summary),
    input: { summary, sourceRoot: 'E:\\ExplicitlySelectedProject' },
  });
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
    mode: 'coding',
    goal: 'Explain the frozen source without modifying it.',
    connectionId: 'connection',
    connectionRevision: 1,
    budgetMicroUsd: 1000000,
    maxOutputTokens: 1000,
    ...(bound ? { projectSnapshotId: 'snapshot' } : {}),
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
  view = await mutate(client, 'Start', { taskId, expectedRevision: view.task.revision, maxSteps });
  return { client, dataDir, taskId, summary, file, view };
}
type Env = Awaited<ReturnType<typeof setup>>;
async function state(env: Env) {
  return env.client.request<UserTaskView>('control.userTask', { taskId: env.taskId });
}
async function modelTurn(env: Env) {
  const s = await state(env);
  const turn = await env.client.request<UserNextTurnResult>('user.nextTurn', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    runId: s.run!.id,
  });
  await env.client.request('model.release', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: turn.view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
  });
  return turn;
}
async function modelResult(
  env: Env,
  turn: UserNextTurnResult,
  tool: unknown = { name: 'project.read', arguments: { path: 'src/main.ts' } },
  candidate = false,
) {
  const writer = StreamSpool.create(env.dataDir, turn.turn!.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  writer.append({
    type: 'model-request',
    version: 1,
    operationId: turn.turn!.operationId,
    taskId: env.taskId,
    requestArtifactHash: turn.execution!.requestArtifactHash,
    priceProfileHash: turn.execution!.priceProfileHash,
  });
  const output = {
    version: 1,
    kind: candidate ? 'candidate' : 'tool',
    message: candidate ? 'Old candidate' : 'Read the explicitly bound snapshot',
    frontier: { summary: 'Inspect source', nextSteps: [], unresolved: [] },
    ...(candidate ? {} : { tool }),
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
  const s = await state(env);
  return env.client.request<TaskView>('model.result', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    operationId: turn.turn!.operationId,
    streamArtifactHash: stream.hash,
  });
}
async function nextTool(env: Env, id = randomUUID()) {
  const s = await state(env);
  return env.client.request<UserToolNextResult>('user.toolNext', {
    id,
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
  });
}
async function toolEnvelope(env: Env, released: UserToolNextResult, edit?: (result: any) => void) {
  const descriptor = released.descriptor!,
    result = executeProjectTool(env.dataDir, descriptor.summary, descriptor.call);
  edit?.(result);
  const artifact = await env.client.putArtifact(canonicalJson(result));
  const receipt = await env.client.putArtifact(
    canonicalJson({
      version: 1,
      requestId: descriptor.requestId,
      attemptId: descriptor.attemptId,
      argsHash: descriptor.argsHash,
      snapshotId: descriptor.summary.id,
      manifestHash: descriptor.summary.manifestHash,
      resultArtifactHash: artifact.hash,
      executorVersion: 'project-readonly-v1',
    }),
  );
  return receipt.hash;
}
async function submitTool(env: Env, requestId: string, receiptArtifactHash: string) {
  const s = await state(env);
  return env.client.request<TaskView>('user.toolResult', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    requestId,
    receiptArtifactHash,
  });
}

describe('immutable project tool authority', () => {
  it('nudges the root after three identical two-page cycles and clears the nudge on a new page', async () => {
    const env = await setup(true, 8);
    const offsets = [0, 8, 0, 8, 0, 8, 16];
    for (const [index, offsetBytes] of offsets.entries()) {
      const turn = await modelTurn(env);
      expect(turn.execution!.request.prompt.includes('READ_CYCLE')).toBe(index === 6);
      await modelResult(env, turn, {
        name: 'project.read',
        arguments: { path: 'src/main.ts', offsetBytes, maxBytes: 8 },
      });
      const released = await nextTool(env);
      await submitTool(env, released.request!.id, await toolEnvelope(env, released));
    }
    const finalTurn = await modelTurn(env);
    expect(finalTurn.execution!.request.prompt).not.toContain('READ_CYCLE');
    expect((await state(env)).toolBudget.callsAllocated).toBe(7);
    await modelResult(env, finalTurn, undefined, true);
    expect((await state(env)).run!.reason).toBe('DELIVERED');
  });

  it('invalidates workspace approval while preserving its revision, grant and lifetime quota through handoff', async () => {
    const env = await setup();
    let s = await state(env);
    await mutate(env.client, 'EnableWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
    });
    s = await state(env);
    await mutate(env.client, 'ReviewWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: s.workspace!.id,
      revisionHash: s.workspace!.revisionHash,
      decision: 'APPROVE',
    });
    const before = await state(env);
    expect(before.workspace!.review!.decision).toBe('APPROVE');
    await mutate(env.client, 'Migrate', {
      taskId: env.taskId,
      expectedRevision: before.view.task.revision,
      mode: 'general',
      connectionId: before.root.modelBinding.connectionId,
      connectionRevision: before.root.modelBinding.connectionRevision,
      priceProfile: before.root.priceProfile,
      maxOutputTokens: before.root.maxOutputTokens,
      reason: 'A new strategy needs a fresh delivery review.',
    });
    const after = await state(env);
    expect(after.workspace).toEqual({ ...before.workspace, review: null });
    expect(after.projectGrant).toEqual(before.projectGrant);
    expect(after.view.task.authorizationVersion).toBe(before.view.task.authorizationVersion);
    const raw = await env.client.request<{ content: string }>(
      'artifact.read',
      after.handoff!.artifactHash,
    );
    expect(JSON.parse(raw.content).workspace.review).toEqual(before.workspace!.review);
    expect(after.allowedActions.reviewWorkspace).toBe(true);
  });
  it('blocks queued/released tool handoff and preserves a settled undisclosed result as versioned history', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    const migrate = async () => {
      const s = await state(env);
      return mutate(env.client, 'Migrate', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        mode: 'research',
        connectionId: s.root.modelBinding.connectionId,
        connectionRevision: s.root.modelBinding.connectionRevision,
        priceProfile: s.root.priceProfile,
        maxOutputTokens: s.root.maxOutputTokens,
        reason: 'Continue the source investigation.',
      });
    };
    await expect(migrate()).rejects.toMatchObject({ code: 'UNRESOLVED_TOOL' });
    const released = await nextTool(env);
    await expect(migrate()).rejects.toMatchObject({ code: 'UNRESOLVED_TOOL' });
    await submitTool(env, released.request!.id, await toolEnvelope(env, released));
    const before = await state(env);
    expect(before.toolRequests[0]!.consumedByTurn).toBeNull();
    await migrate();
    await migrate();
    let s = await state(env);
    expect(s.toolBudget).toEqual(before.toolBudget);
    expect(s.state.handoffToolRequestIds).toEqual([released.request!.id]);
    expect(s.toolRequests[0]!.contractVersion).toBe(before.view.task.contractVersion);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      maxSteps: 1,
    });
    const continued = await modelTurn(env);
    expect(continued.execution!.request.prompt).toContain('exact immutable evidence');
    expect(continued.execution!.request.prompt).toContain('"currentVersion":false');
    expect(continued.execution!.request.prompt).toContain(released.request!.id);
  });
  it.each(['revoke', 'input'] as const)(
    'does not use carried tool IDs to bypass later %s changes',
    async (change) => {
      const env = await setup(),
        turn = await modelTurn(env);
      await modelResult(env, turn);
      const released = await nextTool(env);
      await submitTool(env, released.request!.id, await toolEnvelope(env, released));
      let s = await state(env);
      await mutate(env.client, 'Migrate', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        mode: 'research',
        connectionId: s.root.modelBinding.connectionId,
        connectionRevision: s.root.modelBinding.connectionRevision,
        priceProfile: s.root.priceProfile,
        maxOutputTokens: s.root.maxOutputTokens,
        reason: 'Change the strategy.',
      });
      s = await state(env);
      if (change === 'revoke')
        await mutate(env.client, 'RevokeProject', {
          taskId: env.taskId,
          expectedRevision: s.view.task.revision,
          expectedAuthorizationVersion: s.view.task.authorizationVersion,
        });
      else
        await mutate(env.client, 'Append', {
          taskId: env.taskId,
          expectedRevision: s.view.task.revision,
          message: 'Proceed using new input; do not assume previous observations are current.',
        });
      s = await state(env);
      await mutate(env.client, 'Start', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        maxSteps: 1,
      });
      const continued = await modelTurn(env);
      expect(continued.execution!.request.prompt).not.toContain('exact immutable evidence');
      expect(continued.execution!.request.prompt).not.toContain(released.request!.id);
    },
  );
  it('allows registered snapshot previews after model revocation but rejects unregistered artifacts', async () => {
    const env = await setup();
    const preview = await env.client.request<{ hash: string; content: string }>(
      'artifact.read',
      env.summary.manifestHash,
    );
    expect(preview.hash).toBe(env.summary.manifestHash);
    expect(JSON.parse(preview.content).entries[0].artifactHash).toBe(env.file.hash);
    let s = await state(env);
    await mutate(env.client, 'RevokeProject', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    s = await state(env);
    expect(s.projectGrant!.state).toBe('REVOKED');
    const file = await env.client.request<{ content: string }>('artifact.read', env.file.hash);
    expect(file.content).toContain('exact immutable evidence');
    const orphan = await env.client.putArtifact('This artifact has no registered reference.');
    await expect(env.client.request('artifact.read', orphan.hash)).rejects.toThrow(
      'ARTIFACT_NOT_REFERENCED',
    );
  });
  it('fails closed on a corrupt registered manifest before granting file or manifest preview', async () => {
    const env = await setup(false);
    writeFileSync(join(env.dataDir, 'artifacts', env.summary.manifestHash), '{}');
    await expect(env.client.request('artifact.read', env.file.hash)).rejects.toThrow(
      'ARTIFACT_CORRUPT',
    );
    await expect(env.client.request('artifact.read', env.summary.manifestHash)).rejects.toThrow(
      'ARTIFACT_CORRUPT',
    );
  });
  it('keeps the 256 KiB preview limit for a registered snapshot file', async () => {
    const env = await setup(false, 1, 'x'.repeat(256 * 1024 + 1));
    await expect(env.client.request('artifact.read', env.file.hash)).rejects.toThrow(
      'ARTIFACT_TOO_LARGE_FOR_PREVIEW',
    );
  });
  it('preserves the final-step request, releases once, and injects its real result into the next authorized turn', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    expect(turn.execution!.request.prompt).toContain('"partial":true');
    expect(turn.execution!.request.prompt).not.toContain('ExplicitlySelectedProject');
    await modelResult(env, turn);
    let s = await state(env);
    expect(s.run!.reason).toBe('STEP_LIMIT');
    expect(s.toolRequests[0]!.state).toBe('QUEUED');
    const id = randomUUID(),
      released = await nextTool(env, id);
    expect(released.released).toBe(true);
    expect((await nextTool(env, id)).released).toBe(false);
    const receipt = await toolEnvelope(env, released);
    await submitTool(env, released.request!.id, receipt);
    await submitTool(env, released.request!.id, receipt);
    s = await state(env);
    expect(s.toolBudget.callsAllocated).toBe(1);
    expect(s.toolBudget.scannedBytesUsed).toBe(env.file.size);
    expect(s.view.budget.spent).toBe(14);
    expect(s.toolRequests[0]!.state).toBe('SUCCEEDED');
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      maxSteps: 1,
    });
    const following = await modelTurn(env);
    expect(following.execution!.request.prompt).toContain('exact immutable evidence');
    expect((await state(env)).toolRequests[0]!.consumedByTurn).toBe(following.turn!.id);
  });
  it.each(['../secret', 'C:/outside/file', 'src\\main.ts', 'src/main.ts:secret'])(
    'rejects escaping path %s without local execution',
    async (path) => {
      const env = await setup(),
        turn = await modelTurn(env);
      await modelResult(env, turn, { name: 'project.read', arguments: { path } });
      const s = await state(env);
      expect(s.toolRequests).toEqual([]);
      expect((await nextTool(env)).released).toBe(false);
      expect(s.run!.reason).toBe('MODEL_TOOL_PROTOCOL_ERROR');
      expect(s.view.task).toMatchObject({
        status: 'READY',
        stopReason: 'MODEL_TOOL_PROTOCOL_ERROR',
      });
    },
  );
  it('cannot manufacture a grant for an unbound task or promote a model-written receipt', async () => {
    const env = await setup(false),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    const s = await state(env);
    expect(s.run!.reason).toBe('TOOL_POLICY_DENIED');
    expect(s.toolRequests[0]!.state).toBe('FAILED');
    expect((await nextTool(env)).released).toBe(false);
    await expect(submitTool(env, s.toolRequests[0]!.id, 'a'.repeat(64))).rejects.toThrow();
  });
  it('keeps a final-step queued read paused until explicit resume', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    let s = await state(env);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
    });
    s = await state(env);
    expect(s.run!.state).toBe('PAUSED');
    expect((await nextTool(env)).released).toBe(false);
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      runId: s.run!.id,
    });
    expect((await nextTool(env)).released).toBe(true);
  });
  it('does not promote a result after permission revocation and cannot reread it for recovery', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    const released = await nextTool(env),
      receipt = await toolEnvelope(env, released);
    let s = await state(env);
    await mutate(env.client, 'RevokeProject', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    await submitTool(env, released.request!.id, receipt);
    s = await state(env);
    expect(s.projectGrant!.state).toBe('REVOKED');
    expect(s.toolRequests[0]).toMatchObject({
      state: 'STALE',
      historical: true,
      consumedByTurn: null,
    });
    expect(s.state.candidate).toBeNull();
    const recovery = await env.client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: s.view.task.ownerEpoch,
      requestId: released.request!.id,
    });
    expect(recovery.released).toBe(false);
  });
  it('meters recovery as a new bounded local attempt and refuses an old-attempt receipt', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    const first = await nextTool(env),
      oldReceipt = await toolEnvelope(env, first);
    await env.client.close();
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    let s = await state(env);
    expect(s.toolRequests[0]!.state).toBe('RECOVERY_REQUIRED');
    const recovered = await env.client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: s.view.task.ownerEpoch,
      requestId: first.request!.id,
    });
    expect(recovered.released).toBe(true);
    expect(recovered.descriptor!.attemptId).not.toBe(first.descriptor!.attemptId);
    await expect(submitTool(env, first.request!.id, oldReceipt)).rejects.toMatchObject({
      code: 'TOOL_RECEIPT_MISMATCH',
    });
    await submitTool(env, first.request!.id, await toolEnvelope(env, recovered));
    s = await state(env);
    expect(s.toolBudget.callsAllocated).toBe(2);
    expect(s.toolBudget.scannedBytesUsed).toBe(env.file.size * 2);
    expect(s.view.operations).toHaveLength(1);
  });
  it('rejects inflated scan usage and source references outside the frozen manifest', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    const released = await nextTool(env);
    await expect(
      submitTool(
        env,
        released.request!.id,
        await toolEnvelope(env, released, (result) => {
          result.scannedBytes = env.file.size + 1;
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TOOL_RECEIPT' });
    await expect(
      submitTool(
        env,
        released.request!.id,
        await toolEnvelope(env, released, (result) => {
          result.sourceRefs[0].artifactHash = 'a'.repeat(64);
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_TOOL_SOURCE' });
    const s = await state(env);
    expect(s.toolRequests[0]!.state).toBe('DISPATCHED');
    expect(s.toolBudget.scannedBytesUsed).toBe(0);
    expect(s.toolBudget.scannedBytesReserved).toBe(env.file.size);
  });
  it('shrinks the next capability schema and archives pre-shrink model results', async () => {
    const env = await setup(true, 2),
      turn = await modelTurn(env);
    let s = await state(env);
    await env.client.command(
      command('task.authorize', {
        taskId: env.taskId,
        ownerEpoch: s.view.task.ownerEpoch,
        expectedRevision: s.view.task.revision,
        allowedCapabilities: ['model.generate', 'project.read'],
      }),
    );
    await modelResult(env, turn, undefined, true);
    s = await state(env);
    expect(s.state.candidate).toBeNull();
    expect(s.state.frontier).toBeNull();
    expect(s.view.task.status).toBe('READY');
    expect(s.messages.at(-1)!.historical).toBe(true);
    expect(s.projectGrant!.authorizationVersion).toBe(s.view.task.authorizationVersion);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      maxSteps: 1,
    });
    const next = await modelTurn(env);
    const capability = await env.client.request<{ content: string }>(
      'artifact.read',
      next.turn!.capabilityManifestHash,
    );
    expect(JSON.parse(capability.content).allowedTools).toEqual(['project.read']);
  });
  it('denies a read when the conservative local scan quota is exhausted', async () => {
    const env = await setup(),
      turn = await modelTurn(env);
    await modelResult(env, turn);
    await env.client.close();
    const store = openStore(env.dataDir);
    store.putRecord('user-tool-budget', env.taskId, {
      callsAllocated: 0,
      resultBytesUsed: 0,
      resultBytesReserved: 0,
      scannedBytesUsed: 512 * 1024 * 1024,
      scannedBytesReserved: 0,
    });
    store.close();
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    const denied = await nextTool(env);
    expect(denied.released).toBe(false);
    expect(denied.request!.reason).toBe('TOOL_QUOTA_EXHAUSTED');
    expect((await state(env)).toolBudget.callsAllocated).toBe(0);
  });
});
