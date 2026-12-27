import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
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
import { executeWorkspaceTool, loadWorkspaceRevision } from '../packages/workspaces/src/index.js';
import type { ListChangeSetsView, RevertChangeSetView } from '../packages/contracts/src/review.js';
import { executeProjectTool } from '../packages/projects/src/index.js';
import { StreamSpool, openStore } from '../packages/storage/src/index.js';
const roots: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-workspace-kernel-')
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
  direct = false,
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-workspace-kernel-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const sourceRoot = direct ? join(dataDir, 'project') : 'E:\\ExplicitlySelectedProject';
  if (direct) {
    mkdirSync(join(sourceRoot, 'src'), { recursive: true });
    writeFileSync(join(sourceRoot, 'src', 'main.ts'), fileContent);
  }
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
    input: { summary, sourceRoot },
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
  return { client, dataDir, taskId, summary, file, view, sourceRoot };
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
  proposalOverride: Record<string, unknown> = {},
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
    ...proposalOverride,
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
    result = descriptor.workspace
      ? executeWorkspaceTool(env.dataDir, descriptor.workspace.revisionHash, descriptor.call)
      : executeProjectTool(env.dataDir, descriptor.summary, descriptor.call);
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
      executorVersion: descriptor.workspace ? 'workspace-v1' : 'project-readonly-v1',
      ...(descriptor.workspace
        ? { workspaceId: descriptor.workspace.id, revisionHash: descriptor.workspace.revisionHash }
        : {}),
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

async function enable(env: Env) {
  const s = await state(env);
  await mutate(env.client, 'EnableWorkspace', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
  });
  return (await state(env)).workspace!;
}
async function start(env: Env, maxSteps = 1) {
  const s = await state(env);
  await mutate(env.client, 'Start', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    maxSteps,
  });
}
async function edit(env: Env, content = 'export const value = 42;\n') {
  const s = await state(env),
    revision = loadWorkspaceRevision(env.dataDir, s.workspace!.revisionHash);
  const original = executeWorkspaceTool(env.dataDir, s.workspace!.revisionHash, {
    name: 'workspace.list',
    arguments: {},
  });
  if (original.payload.kind !== 'list') throw new Error('Expected list');
  const turn = await modelTurn(env);
  await modelResult(env, turn, {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: s.workspace!.revisionHash,
      edits: [
        {
          op: 'write',
          path: 'src/main.ts',
          expectedHash: original.payload.entries[0]!.artifactHash,
          content,
        },
      ],
    },
  });
  return nextTool(env);
}
async function review(env: Env, decision: 'APPROVE' | 'REJECT') {
  const s = await state(env);
  return mutate(env.client, 'ReviewWorkspace', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    workspaceId: s.workspace!.id,
    revisionHash: s.workspace!.revisionHash,
    decision,
  });
}
describe('working copy actor authority', () => {
  it.each([
    ['workspace.read', { path: 'src/main.ts' }],
    ['workspace.list', {}],
    ['workspace.search', { query: 'observed' }],
  ] as const)(
    'settles %s against one refreshed revision and manifest after a direct file change',
    async (name, args) => {
      const env = await setup(true, 1, 'export const value = 1;\n', true);
      const workspace = await enable(env);
      expect(workspace.rootPath).toBe(env.sourceRoot);
      await start(env, 2);
      const turn = await modelTurn(env);
      await modelResult(env, turn, { name, arguments: args });
      const next = 'export const value = "observed";\n';
      writeFileSync(join(env.sourceRoot, 'src', 'main.ts'), next);
      const released = await nextTool(env);
      expect(released.released).toBe(true);
      const { request, descriptor } = released;
      expect(request!.revisionHash).not.toBe(workspace.revisionHash);
      const revision = loadWorkspaceRevision(env.dataDir, request!.revisionHash!);
      expect(descriptor!.summary).toEqual(revision.project);
      expect(request!.manifestHash).toBe(revision.project.manifestHash);
      expect(request!.snapshotId).toBe(revision.project.id);
      const original = loadWorkspaceRevision(env.dataDir, workspace.revisionHash);
      expect(original.project.manifestHash).not.toBe(revision.project.manifestHash);
      const stale = await toolEnvelope(env, released, (result) => {
        result.manifestHash = original.project.manifestHash;
      });
      await expect(submitTool(env, request!.id, stale)).rejects.toMatchObject({
        code: 'INVALID_TOOL_RECEIPT',
      });
      const receipt = await toolEnvelope(env, released, (result) => {
        expect(result.status).toBe('OK');
        if (name === 'workspace.read') expect(result.payload.text).toBe(next);
      });
      await submitTool(env, request!.id, receipt);
      expect((await state(env)).toolRequests.at(-1)).toMatchObject({
        id: request!.id,
        state: 'SUCCEEDED',
        revisionHash: request!.revisionHash,
        manifestHash: revision.project.manifestHash,
        receiptArtifactHash: receipt,
      });
    },
  );

  it('keeps a queued edit pinned and preserves a direct file changed before release', async () => {
    const env = await setup(true, 1, 'original\n', true);
    const workspace = await enable(env);
    await start(env, 2);
    const path = 'src/main.ts';
    await modelResult(env, await modelTurn(env), {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: workspace.revisionHash,
        edits: [{ op: 'write', path, expectedHash: env.file.hash, content: 'proposal\n' }],
      },
    });
    const target = join(env.sourceRoot, 'src', 'main.ts');
    writeFileSync(target, 'user edit\n');
    const issued = await nextTool(env);
    expect(issued.released).toBe(true);
    expect(issued.request!.revisionHash).toBe(workspace.revisionHash);
    const receipt = await toolEnvelope(env, issued, (result) => {
      expect(result).toMatchObject({
        status: 'CONFLICT',
        payload: { code: 'WORKSPACE_DISK_CONFLICT' },
      });
    });
    await submitTool(env, issued.request!.id, receipt);
    expect((await state(env)).toolRequests.at(-1)?.resultStatus).toBe('CONFLICT');
    expect(readFileSync(target, 'utf8')).toBe('user edit\n');
  });

  it('continues an existing project chat and writes to its source without an approval step', async () => {
    const env = await setup(true, 1, 'export const value = 7;\n', true);
    let current = await state(env);
    expect(current.workspace).toBeNull();
    await modelResult(env, await modelTurn(env), undefined, true);
    current = await state(env);
    const { inputVersion, contractVersion, authorizationVersion, ownerEpoch } = current.view.task;
    const input = {
      taskId: env.taskId,
      submissionId: randomUUID(),
      message: '把结果写入 src/main.ts。',
      intent: 'ADVANCE',
      expectedInputVersion: inputVersion,
      expectedContractVersion: contractVersion,
      expectedAuthorizationVersion: authorizationVersion,
      expectedOwnerEpoch: ownerEpoch,
      expectedRunId: current.run!.id,
      runPolicy: { maxSteps: 2 },
      enableProjectEdits: true,
    };
    const applied = await env.client.request<{
      result: { receipt: { status: string; reason: string | null } };
    }>('control.userSubmit', { id: randomUUID(), hash: hash(input), input });
    expect(applied.result.receipt).toMatchObject({ status: 'APPLIED', reason: null });
    expect((await state(env)).workspace?.rootPath).toBe(env.sourceRoot);
    const updated = 'export const value = 42;\n';
    const issued = await edit(env, updated);
    expect(issued.released).toBe(true);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    expect(readFileSync(join(env.sourceRoot, 'src', 'main.ts'), 'utf8')).toBe(updated);
  });
  it('closes an exhausted resumed edit run at tool settlement without a further model admission', async () => {
    const env = await setup();
    const workspace = await enable(env);
    await start(env);
    const turn = await modelTurn(env);
    await modelResult(env, turn, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: workspace.revisionHash,
        edits: [
          { op: 'create', path: 'src/final.ts', expectedHash: null, content: 'final local edit' },
        ],
      },
    });
    let s = await state(env);
    await mutate(env.client, 'Pause', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
    });
    s = await state(env);
    expect(s.run!.state).toBe('PAUSED');
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      runId: s.run!.id,
    });
    const issued = await nextTool(env);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    s = await state(env);
    expect(s.run!.state).toBe('STOPPED');
    expect(s.run!.reason).toBe('STEP_LIMIT');
    expect(s.view.task.status).toBe('READY');
    expect(s.view.operations).toHaveLength(1);
    expect(s.workspace!.sequence).toBe(1);
  });
  it('recalls disclosed tool evidence and browses history pages after a later grant revocation', async () => {
    const env = await setup();
    await enable(env);
    await start(env, 2);
    const issued = await edit(env);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    const consumer = await modelTurn(env);
    await modelResult(env, consumer, undefined, true);
    let s = await state(env);
    expect(s.toolRequests[0]!.consumedByTurn).toBe(consumer.turn!.id);
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: s.workspace!.id,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    await start(env, 2);
    const recall = await modelTurn(env);
    await modelResult(env, recall, undefined, true, {
      kind: 'recall',
      recallToolRequestIds: [issued.request!.id],
      history: { kind: 'tools', offset: 0 },
    });
    s = await state(env);
    expect(s.state.recallToolRequestIds).toEqual([issued.request!.id]);
    expect(s.state.history).toEqual({ kind: 'tools', offset: 0 });
    const recalled = await modelTurn(env);
    const context = JSON.parse(
      (await env.client.request<any>('artifact.read', recalled.turn!.contextArtifactHash)).content,
    );
    expect(context.manifest.recalledToolRequestIds).toEqual([issued.request!.id]);
    expect(context.manifest.history).toEqual({ kind: 'tools', offset: 0 });
    s = await state(env);
    expect(s.state.recallToolRequestIds).toBeUndefined();
    expect(s.state.history).toBeUndefined();
  });
  it.each(['late', 'prepared-only'] as const)(
    'does not disclose or recall an old scope result that was %s',
    async (scenario) => {
      const env = await setup();
      await enable(env);
      await start(env, 2);
      const issued = await edit(env),
        receipt = await toolEnvelope(env, issued);
      if (scenario === 'prepared-only') {
        await submitTool(env, issued.request!.id, receipt);
        const s = await state(env);
        // Context admission is not disclosure: deliberately do not call model.release.
        await env.client.request('user.nextTurn', {
          id: randomUUID(),
          taskId: env.taskId,
          ownerEpoch: s.view.task.ownerEpoch,
          runId: s.run!.id,
        });
      }
      let s = await state(env);
      await mutate(env.client, 'RevokeWorkspace', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        workspaceId: s.workspace!.id,
        expectedAuthorizationVersion: s.view.task.authorizationVersion,
      });
      if (scenario === 'late') await submitTool(env, issued.request!.id, receipt);
      await start(env, 2);
      const turn = await modelTurn(env);
      s = await state(env);
      expect(turn.execution!.request.prompt).not.toContain(s.toolRequests[0]!.resultArtifactHash!);
      await modelResult(env, turn, undefined, true, {
        kind: 'recall',
        recallToolRequestIds: [issued.request!.id],
      });
      expect((await state(env)).view.task.stopReason).toBe('CONTEXT_REFERENCE_INVALID');
    },
  );
  it.each(['missing', 'corrupt'] as const)(
    'refuses workspace approval when a delivered file is %s and never waits on a final review',
    async (fault) => {
      const env = await setup();
      await enable(env);
      await start(env);
      const issued = await edit(env);
      await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
      await start(env);
      const turn = await modelTurn(env);
      await modelResult(env, turn, undefined, true);
      /*
       * A candidate is delivered the moment it arrives, so the chat has no
       * candidate left to review: reviewUserTask is not part of this path.
       */
      let s = await state(env);
      expect(s.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(s.state.candidate).toBeNull();
      expect(s.view.task.status).toBe('READY');
      expect(s.allowedActions.review).toBe(false);
      await expect(
        mutate(env.client, 'Review', {
          taskId: env.taskId,
          expectedRevision: s.view.task.revision,
          turnId: s.turns.at(-1)!.id,
          artifactHash: s.messages.at(-1)!.artifactHash,
          decision: 'APPROVE',
        }),
      ).rejects.toThrow('UNKNOWN_REQUEST');
      const page = await env.client.request<any>('control.userWorkspaceGet', {
        taskId: env.taskId,
      });
      const artifactHash = page.changes[0].afterHash;
      const artifact = await env.client.request<any>('artifact.read', artifactHash);
      const path = join(env.dataDir, 'artifacts', artifactHash);
      const damage = () => {
        if (fault === 'missing') unlinkSync(path);
        else writeFileSync(path, 'CORRUPTED STORED CONTENT');
      };
      /*
       * Reviewing the working copy still verifies the exact delivered bytes, so
       * missing or corrupt evidence must be refused rather than approved.
       */
      damage();
      await expect(review(env, 'APPROVE')).rejects.toMatchObject({
        code: 'WORKSPACE_ARTIFACT_INVALID',
      });
      expect((await state(env)).workspace!.review).toBeNull();
      writeFileSync(path, artifact.content);
      await review(env, 'APPROVE');
      s = await state(env);
      expect(s.workspace!.review!.decision).toBe('APPROVE');
      expect(s.view.task.status).toBe('READY');
      expect(s.reviews).toHaveLength(0);
    },
  );
  it('hard-stops repeated uncertain edits at the per-task write budget and cannot reset it by re-enabling', async () => {
    const env = await setup();
    await enable(env);
    await start(env);
    const issued = await edit(env);
    for (let index = 0; index < 31; index++) {
      const s = await state(env);
      const next = await env.client.request<UserToolNextResult>('user.toolRecover', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: s.view.task.ownerEpoch,
        requestId: issued.request!.id,
      });
      expect(next.released).toBe(true);
    }
    let s = await state(env);
    const denied = await env.client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: s.view.task.ownerEpoch,
      requestId: issued.request!.id,
    });
    expect(denied.released).toBe(false);
    s = await state(env);
    expect(s.workspace!.writtenBytesUsed).toBe(32 * 1048576);
    expect(s.workspace!.writtenBytesReserved).toBe(0);
    expect(s.view.task.stopReason).toBe('TOOL_QUOTA_EXHAUSTED');
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: s.workspace!.id,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    expect((await enable(env)).writtenBytesUsed).toBe(32 * 1048576);
    await start(env);
    const turn = await modelTurn(env);
    const capability = JSON.parse(
      (await env.client.request<any>('artifact.read', turn.turn!.capabilityManifestHash)).content,
    );
    expect(capability.allowedTools).not.toContain('workspace.edit');
    expect(capability.allowedTools).toContain('workspace.read');
  });
  it('supports mixed no-op and real edits and scopes paginated file review to the current head', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const turn = await modelTurn(env);
    const original = executeProjectTool(env.dataDir, env.summary, {
      name: 'project.read',
      arguments: { path: 'src/main.ts' },
    });
    if (original.payload.kind !== 'read') throw new Error('Expected read');
    await modelResult(env, turn, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: initial.revisionHash,
        edits: [
          {
            op: 'write',
            path: 'src/main.ts',
            expectedHash: env.file.hash,
            content: original.payload.text,
          },
          { op: 'create', path: 'src/new.ts', expectedHash: null, content: 'new content' },
        ],
      },
    });
    const issued = await nextTool(env);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    const s = await state(env);
    expect(s.workspace!.sequence).toBe(1);
    expect(s.workspace!.writtenBytesUsed).toBe(env.file.size + Buffer.byteLength('new content'));
    const watched = await env.client.request('control.workspaceWatchSource', {
      taskId: env.taskId,
      path: 'src',
      afterRevision: initial.revisionHash,
    });
    expect(watched).toMatchObject({
      roots: [],
      revisionHash: s.workspace!.revisionHash,
      changes: [{ path: 'src/new.ts', kind: 'added' }],
    });
    const page = await env.client.request<any>('control.userWorkspaceFile', {
      taskId: env.taskId,
      revisionHash: s.workspace!.revisionHash,
      path: 'src/new.ts',
      side: 'HEAD',
      maxBytes: 3,
    });
    expect(page.text).toBe('new');
    expect(page.nextOffsetBytes).toBe(3);
    expect(
      (
        await env.client.request<any>('control.userWorkspaceFile', {
          taskId: env.taskId,
          revisionHash: s.workspace!.revisionHash,
          path: 'src/new.ts',
          side: 'BASE',
        })
      ).missing,
    ).toBe(true);
    await expect(
      env.client.request('control.userWorkspaceFile', {
        taskId: env.taskId,
        revisionHash: initial.revisionHash,
        path: 'src/main.ts',
        side: 'HEAD',
      }),
    ).rejects.toMatchObject({ code: 'STALE_WORKSPACE' });
    await review(env, 'APPROVE');
    let current = await state(env);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: current.view.task.revision,
      message: 'Retain the same copy and reconsider correctness.',
    });
    current = await state(env);
    expect(current.workspace!.review).toBeNull();
    expect(current.workspace!.revisionHash).toBe(s.workspace!.revisionHash);
  });
  it('preserves committed head and global write accounting through revoke, re-enable and project replacement', async () => {
    const env = await setup();
    await enable(env);
    await start(env);
    const issued = await edit(env);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    let s = await state(env);
    const changed = s.workspace!;
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: changed.id,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    const restored = await enable(env);
    expect(restored.revisionHash).toBe(changed.revisionHash);
    expect(restored.writtenBytesUsed).toBe(changed.writtenBytesUsed);
    const second = { ...env.summary, id: 'second-snapshot' };
    await env.client.request('control.projectRegister', {
      id: randomUUID(),
      hash: hash(second),
      input: { summary: second, sourceRoot: 'E:\\DifferentSource' },
    });
    s = await state(env);
    await mutate(env.client, 'BindProject', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      snapshotId: second.id,
    });
    const newCopy = await enable(env);
    expect(newCopy.id).not.toBe(changed.id);
    expect(newCopy.sequence).toBe(0);
    expect(newCopy.writtenBytesUsed).toBe(changed.writtenBytesUsed);
  });
  it('requires explicit write authorization and commits exactly once with independently reviewable content', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const released = await edit(env);
    expect(released.released).toBe(true);
    expect((await state(env)).workspace!.revisionHash).toBe(initial.revisionHash);
    const receipt = await toolEnvelope(env, released);
    await submitTool(env, released.request!.id, receipt);
    const s = await state(env);
    expect(s.workspace!.sequence).toBe(1);
    expect(s.workspace!.review).toBeNull();
    expect(s.workspace!.writtenBytesUsed).toBe(Buffer.byteLength('export const value = 42;\n'));
    expect(s.workspace!.writtenBytesReserved).toBe(0);
    await submitTool(env, released.request!.id, receipt);
    expect((await state(env)).workspace).toEqual(s.workspace);
    const page = await env.client.request<any>('control.userWorkspaceGet', { taskId: env.taskId });
    expect(page.changes).toHaveLength(1);
    expect(page.changes[0].beforeHash).toBe(env.file.hash);
    expect(
      (await env.client.request<any>('artifact.read', page.changes[0].afterHash)).content,
    ).toContain('42');
    expect(
      executeProjectTool(env.dataDir, env.summary, {
        name: 'project.read',
        arguments: { path: 'src/main.ts' },
      }).payload,
    ).toMatchObject({ text: expect.stringContaining('value = 7') });
    await start(env);
    const next = await modelTurn(env);
    expect(next.execution!.request.prompt).toContain(s.workspace!.revisionHash);
    expect(next.execution!.request.prompt).toContain('nextRevisionHash');
  });
  it('denies workspace tools before enable and preserves the base read grant on revoke', async () => {
    const env = await setup();
    const turn = await modelTurn(env);
    await modelResult(env, turn, { name: 'workspace.list', arguments: {} });
    expect((await state(env)).view.task.stopReason).toBe('TOOL_POLICY_DENIED');
    expect((await nextTool(env)).released).toBe(false);
    await enable(env);
    let s = await state(env);
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: s.workspace!.id,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    s = await state(env);
    expect(s.workspace!.state).toBe('REVOKED');
    expect(s.projectGrant!.state).toBe('ACTIVE');
    expect(s.view.task.allowedCapabilities).not.toContain('workspace.edit');
    expect(s.view.task.allowedCapabilities).toContain('project.read');
  });
  it('archives a late edit after revoke without changing its head and preserves reservations and original copy on re-enable', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const released = await edit(env),
      receipt = await toolEnvelope(env, released);
    let s = await state(env);
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      workspaceId: s.workspace!.id,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    const restored = await enable(env);
    expect(restored.id).toBe(initial.id);
    expect(restored.writtenBytesReserved).toBe(1048576);
    await submitTool(env, released.request!.id, receipt);
    s = await state(env);
    expect(s.workspace!.revisionHash).toBe(initial.revisionHash);
    expect(s.toolRequests.at(-1)!.state).toBe('STALE');
    expect(s.workspace!.writtenBytesReserved).toBe(0);
    expect(s.workspace!.writtenBytesUsed).toBeGreaterThan(0);
  });
  it('delivers without a final review gate and invalidates a workspace approval after another edit', async () => {
    const env = await setup();
    await enable(env);
    await start(env);
    const first = await edit(env);
    await submitTool(env, first.request!.id, await toolEnvelope(env, first));
    await start(env);
    const turn = await modelTurn(env);
    await modelResult(env, turn, undefined, true);
    let s = await state(env);
    // The candidate ends the run as a delivery instead of parking the task.
    expect(s.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(s.state.candidate).toBeNull();
    expect(s.view.task.status).toBe('READY');
    expect(s.reviews).toHaveLength(0);
    await review(env, 'APPROVE');
    s = await state(env);
    expect(s.workspace!.review!.decision).toBe('APPROVE');
    expect(s.view.task.status).toBe('READY');
    /*
     * An approval covers one exact revision. Committing another edit must
     * invalidate it rather than let stale consent cover new content.
     */
    await start(env);
    const second = await edit(env, 'export const value = 100;\n');
    await submitTool(env, second.request!.id, await toolEnvelope(env, second));
    s = await state(env);
    expect(s.workspace!.review).toBeNull();
    expect(s.workspace!.sequence).toBe(2);
    await start(env);
    const done = await modelTurn(env);
    await modelResult(env, done, undefined, true);
    s = await state(env);
    expect(s.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(s.state.candidate).toBeNull();
    expect(s.view.task.status).toBe('READY');
  });
  it('treats a wrong expected revision as conflict without advancing head or spending write bytes', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const turn = await modelTurn(env);
    await modelResult(env, turn, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: '0'.repeat(64),
        edits: [{ op: 'delete', path: 'src/main.ts', expectedHash: env.file.hash }],
      },
    });
    const issued = await nextTool(env);
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    const s = await state(env);
    expect(s.workspace!.revisionHash).toBe(initial.revisionHash);
    expect(s.workspace!.writtenBytesUsed).toBe(0);
    expect(s.toolRequests.at(-1)!.resultStatus).toBe('CONFLICT');
    expect(s.toolRequests.at(-1)!.state).toBe('FAILED');
  });
  it('rejects forged child content even when identity, paths and ancestry are valid', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const issued = await edit(env);
    const forged = executeWorkspaceTool(env.dataDir, initial.revisionHash, {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: initial.revisionHash,
        edits: [
          {
            op: 'write',
            path: 'src/main.ts',
            expectedHash: env.file.hash,
            content: 'forged content',
          },
        ],
      },
    });
    const receipt = await toolEnvelope(env, issued, (result) => Object.assign(result, forged));
    await expect(submitTool(env, issued.request!.id, receipt)).rejects.toMatchObject({
      code: 'INVALID_TOOL_RECEIPT',
    });
    expect((await state(env)).workspace!.revisionHash).toBe(initial.revisionHash);
  });
  it('lists change sets and undoes one because the head moved, not by rewriting it', async () => {
    const env = await setup();
    const initial = await enable(env);
    await start(env);
    const issued = await edit(env, 'export const value = 99;\n');
    await submitTool(env, issued.request!.id, await toolEnvelope(env, issued));
    // One edit, so one change set, and the branch root is not one of them.
    let s = await state(env);
    const edited = s.workspace!.revisionHash;
    expect(edited).not.toBe(initial.revisionHash);
    const listed = await env.client.request<ListChangeSetsView>('control.changeSets', {
      taskId: env.taskId,
      limit: 10,
    });
    expect(listed.total).toBe(1);
    expect(listed.head).toBe(edited);
    expect(listed.changeSets[0]!.files.map((file) => file.path)).toEqual(['src/main.ts']);
    expect(listed.changeSets[0]!.totalAdded).toBeGreaterThan(0);

    // A stale head must be refused rather than force the undo onto a newer state.
    await expect(
      env.client.request('control.changeSetRevert', {
        id: randomUUID(),
        hash: hash({ kind: 'ChangeSetRevert', input: 'stale' }),
        input: {
          taskId: env.taskId,
          expectedRevision: s.view.task.revision,
          expectedHead: initial.revisionHash,
          revisionHash: initial.revisionHash,
          reason: '',
        },
      }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    // A write case returns the applied envelope, exactly like the other mutations.
    const reverted = (
      await env.client.request<{ result: RevertChangeSetView }>('control.changeSetRevert', {
        id: randomUUID(),
        hash: hash({ kind: 'ChangeSetRevert', input: 'undo' }),
        input: {
          taskId: env.taskId,
          expectedRevision: s.view.task.revision,
          expectedHead: edited,
          revisionHash: initial.revisionHash,
          reason: 'undo the edit',
        },
      })
    ).result;
    s = await state(env);
    expect(reverted.revertedRevisionHash).toBe(initial.revisionHash);
    expect(s.workspace!.revisionHash).toBe(reverted.revisionHash);
    // The undo is a new revision on top of the old head: history is intact.
    const restored = loadWorkspaceRevision(env.dataDir, reverted.revisionHash);
    expect(restored.parentRevisionHash).toBe(edited);
    expect(loadWorkspaceRevision(env.dataDir, edited).sequence).toBe(1);
    expect(restored.sequence).toBe(2);
    expect(restored.project.manifestHash).toBe(
      loadWorkspaceRevision(env.dataDir, initial.revisionHash).project.manifestHash,
    );

    // The undo itself is a change set, so it can be undone again.
    const afterUndo = await env.client.request<ListChangeSetsView>('control.changeSets', {
      taskId: env.taskId,
      limit: 10,
    });
    expect(afterUndo.total).toBe(2);
    expect(afterUndo.changeSets[0]!.revisionHash).toBe(reverted.revisionHash);
  });
  it('recovers the same edit after restart with conservative abandoned write accounting', async () => {
    const env = await setup();
    await enable(env);
    await start(env);
    const issued = await edit(env);
    const original = executeWorkspaceTool(
      env.dataDir,
      issued.descriptor!.workspace!.revisionHash,
      issued.descriptor!.call,
    );
    await env.client.close();
    clients.splice(clients.indexOf(env.client), 1);
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    let s = await state(env);
    expect(s.toolRequests.at(-1)!.state).toBe('RECOVERY_REQUIRED');
    const recovered = await env.client.request<UserToolNextResult>('user.toolRecover', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: s.view.task.ownerEpoch,
      requestId: issued.request!.id,
    });
    expect(recovered.request!.attempt).toBe(2);
    await submitTool(env, recovered.request!.id, await toolEnvelope(env, recovered));
    s = await state(env);
    expect(original.payload.kind === 'edit' && original.payload.nextRevisionHash).toBe(
      s.workspace!.revisionHash,
    );
    expect(s.workspace!.writtenBytesUsed).toBe(
      1048576 + Buffer.byteLength('export const value = 42;\n'),
    );
    expect(s.workspace!.writtenBytesReserved).toBe(0);
  });
});
