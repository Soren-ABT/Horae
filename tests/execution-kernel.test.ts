import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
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
import { executeProjectTool } from '../packages/projects/src/index.js';
import { StreamSpool, openStore } from '../packages/storage/src/index.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { executeReleasedProjectTool } from '../dist/packages/kernel/src/project-runner.js';
import {
  EXECUTION_ENVIRONMENT,
  type ExecutionObservation,
} from '../packages/contracts/src/execution.js';
import type {
  ExecutionActionRelease,
  ExecutionJob,
  UserExecutionsView,
  ExecutionToolResult,
  ExecutionLogPage,
} from '../packages/contracts/src/user-execution.js';
import type { UserApprovalView } from '../packages/contracts/src/approval.js';
import { readSessionBundle } from '../packages/kernel/src/session-bundle.js';
import { executionEvidence } from '../packages/kernel/src/coding-verification.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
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
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-workspace-kernel-'));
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

async function executionSetup(maxSteps = 3) {
  const env = await setup();
  let s = await state(env);
  await mutate(env.client, 'EnableWorkspace', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
  });
  await env.client.request('execution.environmentRegister', {
    status: 'AVAILABLE',
    reasonCode: 'READY',
    reason: 'Synthetic Engine API probe',
    checkedAt: new Date().toISOString(),
    environment: EXECUTION_ENVIRONMENT,
    engineVersion: 'test',
    apiVersion: '1.51',
  });
  s = await state(env);
  await mutate(env.client, 'EnableExecution', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    environmentId: EXECUTION_ENVIRONMENT.id,
    environmentRevision: 1,
  });
  s = await state(env);
  await mutate(env.client, 'Start', {
    taskId: env.taskId,
    expectedRevision: s.view.task.revision,
    maxSteps,
  });
  return env;
}
async function proposeExecution(env: Env) {
  const s = await state(env),
    turn = await modelTurn(env);
  await modelResult(env, turn, {
    name: 'workspace.run',
    arguments: {
      expectedRevisionHash: s.workspace!.revisionHash,
      argv: ['node', '--version'],
      timeoutMs: 30000,
    },
  });
  return nextTool(env);
}
async function jobs(env: Env) {
  return env.client.request<UserExecutionsView>('control.userExecutions', { taskId: env.taskId });
}
async function claim(env: Env, jobId: string, reconcile = false, id = randomUUID()) {
  const s = await state(env);
  return env.client.request<ExecutionActionRelease>('execution.claimAction', {
    id,
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    jobId,
    reconcile,
  });
}
async function observe(env: Env, release: ExecutionActionRelease, result: unknown) {
  const artifact = await env.client.putArtifact(
    canonicalJson({ kind: release.action!.kind, result }),
  );
  const s = await state(env);
  return env.client.request<TaskView>('execution.observe', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: s.view.task.ownerEpoch,
    jobId: release.job.id,
    actionId: release.action!.id,
    resultArtifactHash: artifact.hash,
  });
}
const handle = (release: ExecutionActionRelease) => ({
  requestHash: release.descriptor.requestHash,
  containerId: 'a'.repeat(64),
  stagingContainerId: 'b'.repeat(64),
});
function observation(
  release: ExecutionActionRelease,
  kind: ExecutionObservation['state'],
  exitCode: number | null = null,
): ExecutionObservation {
  return {
    state: kind,
    handle: handle(release),
    exitCode,
    oomKilled: false,
    startedAt: kind === 'CREATED' ? null : new Date().toISOString(),
    finishedAt: kind === 'EXITED' ? new Date().toISOString() : null,
    observedAt: new Date().toISOString(),
    reason: 'Synthetic engine observation',
  };
}
async function prepared(env: Env) {
  const tool = await proposeExecution(env),
    jobId = tool.descriptor!.executionJobId!;
  const prepare = await claim(env, jobId);
  expect(prepare.action?.kind).toBe('PREPARE');
  await observe(env, prepare, {
    status: 'PREPARED',
    handle: handle(prepare),
    reason: 'Input verified',
  });
  return { tool, jobId, prepare };
}
async function collectCleanup(
  env: Env,
  jobId: string,
  stdout = Buffer.from('synthetic output\n'),
  stderr = Buffer.alloc(0),
  exitCode = 0,
) {
  const collect = await claim(env, jobId);
  expect(collect.action?.kind).toBe('COLLECT');
  const artifacts = new ArtifactStore(env.dataDir),
    out = artifacts.put(stdout),
    err = artifacts.put(stderr);
  await observe(env, collect, {
    status: 'COLLECTED',
    reason: 'Retained output',
    output: {
      stdoutHash: out.hash,
      stderrHash: err.hash,
      stdoutBytes: out.size,
      stderrBytes: err.size,
      truncated: false,
      completeness: 'NOT_PROVEN',
      observation: observation(collect, 'EXITED', exitCode),
    },
  });
  const cleanup = await claim(env, jobId);
  expect(cleanup.action?.kind).toBe('CLEANUP');
  await observe(env, cleanup, {
    status: 'CLEANED',
    reason: 'Original containers and volume removed',
  });
  return { out, err };
}
describe('durable execution actor authority', () => {
  it.each([
    ['VETO', 'deny workspace.run path private/**', 'printf kept | sort > private/report.txt'],
    ['ASK', 'ask workspace.run argv-prefix ["sort","-r"]', 'sort < src/main.ts -r | cat 2>&1'],
  ] as const)(
    'applies a Bash %s before admitting an execution job',
    async (decision, text, script) => {
      const env = await executionSetup();
      await mutate(env.client, 'SetPermission', {
        taskId: env.taskId,
        expectedRevision: 0,
        ruleEdit: { scope: 'TASK', expectedRevision: 0, text },
      });
      const s = await state(env);
      const argv = ['/bin/bash', '-c', script];
      await modelResult(env, await modelTurn(env), {
        name: 'workspace.run',
        arguments: { expectedRevisionHash: s.workspace!.revisionHash, argv, timeoutMs: 30000 },
      });
      expect((await nextTool(env)).released).toBe(false);
      expect((await jobs(env)).totalJobs).toBe(0);
      const events = await env.client.request<Array<{ type: string; payload: unknown }>>('events', {
        taskId: env.taskId,
        after: 0,
      });
      expect(
        events.filter((event) => event.type === 'ToolHookObserved').map((event) => event.payload),
      ).toContainEqual(
        expect.objectContaining({
          input: expect.objectContaining({ tool: 'workspace.run', phase: 'PROPOSAL' }),
          outcome: expect.objectContaining({ decision, scope: 'TASK' }),
          bash: { status: 'READY', commands: 2, redirections: 1 },
        }),
      );
      const approvals = await env.client.request<UserApprovalView>('control.userApprovals', {
        taskId: env.taskId,
      });
      if (decision === 'VETO') {
        expect(approvals.requests).toHaveLength(0);
        expect((await state(env)).toolRequests).toContainEqual(
          expect.objectContaining({
            reason: 'TOOL_RULE_VETO',
          }),
        );
        return;
      }
      const request = approvals.requests.find(({ status }) => status === 'PENDING')!;
      expect(request.descriptor.call).toMatchObject({ name: 'workspace.run', arguments: { argv } });
      await mutate(env.client, 'ApprovalDecide', {
        taskId: env.taskId,
        approvalId: request.id,
        expectedPolicyRevision: approvals.policy.revision,
        decision: 'APPROVE',
        reason: 'Approve the observed Bash pipeline',
      });
      const accepted = await nextTool(env);
      expect(accepted.released).toBe(true);
      const preparation = await claim(env, accepted.descriptor!.executionJobId!);
      expect(preparation.action?.kind).toBe('PREPARE');
      expect(preparation.job.launchAuthorization?.source).toBe('APPROVAL');
      expect(preparation.descriptor.request.argv).toEqual(argv);
    },
  );
  async function finished(env: Env, bytes = Buffer.from('x'.repeat(7000) + 'TAIL_EVIDENCE')) {
    const { jobId } = await prepared(env),
      start = await claim(env, jobId);
    await observe(env, start, observation(start, 'EXITED', 0));
    const output = await collectCleanup(env, jobId, bytes);
    return { jobId, ...output };
  }
  async function log(env: Env, jobId: string, offsetBytes = 0, maxBytes = 4096, id = randomUUID()) {
    const turn = await modelTurn(env);
    await modelResult(env, turn, {
      name: 'workspace.log',
      arguments: { jobId, stream: 'stdout', offsetBytes, maxBytes },
    });
    const result = await nextTool(env, id);
    expect(result.released).toBe(false);
    expect(result.descriptor).toBeNull();
    return {
      ...result,
      contextHash: turn.turn!.contextArtifactHash,
      body: JSON.parse(
        new ArtifactStore(env.dataDir).read(result.request!.resultArtifactHash!).toString('utf8'),
      ),
    };
  }
  it('reads full retained logs through bounded actor-local pages and idempotent receipts', async () => {
    const env = await executionSetup(),
      { jobId, out } = await finished(env),
      firstId = randomUUID();
    const first = await log(env, jobId, 0, 4096, firstId),
      before = await state(env);
    expect(first.body.payload).toMatchObject({
      kind: 'execution_log',
      jobId,
      stream: 'stdout',
      offsetBytes: 0,
      bytesRead: 4096,
      totalBytes: out.size,
      artifactHash: out.hash,
      nextOffsetBytes: 4096,
      completeness: 'NOT_PROVEN',
      encoding: 'utf8-replacement',
    });
    expect(first.body.scannedBytes).toBe(out.size);
    const replay = await nextTool(env, firstId);
    expect(replay.released).toBe(false);
    expect((await state(env)).toolBudget).toEqual(before.toolBudget);
    const second = await log(env, jobId, 4096),
      after = await state(env);
    expect(second.body.payload.content).toContain('TAIL_EVIDENCE');
    expect(second.body.payload.nextOffsetBytes).toBeNull();
    expect(after.toolBudget.scannedBytesUsed).toBe(out.size * 2);
    expect(after.toolBudget.scannedBytesReserved).toBe(0);
    expect(after.toolBudget.resultBytesReserved).toBe(0);
    expect(after.run).toMatchObject({ state: 'STOPPED', reason: 'STEP_LIMIT' });
    expect((await jobs(env)).budget).toEqual({
      jobsAllocated: 1,
      timeMsUsed: 30000,
      timeMsReserved: 0,
    });
    expect((await jobs(env)).totalJobs).toBe(1);
    expect(after.view.evidence).toEqual([]);
  });
  it('allows a saved log from an older head of the same working copy without relabelling its source', async () => {
    const env = await executionSetup(4),
      { jobId } = await finished(env),
      before = await state(env),
      sourceRevision = before.workspace!.revisionHash;
    const project = loadWorkspaceRevision(env.dataDir, sourceRevision).project;
    const manifest = JSON.parse(
      new ArtifactStore(env.dataDir).read(project.manifestHash).toString('utf8'),
    );
    await modelResult(env, await modelTurn(env), {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: sourceRevision,
        edits: [
          {
            op: 'write',
            path: 'src/main.ts',
            expectedHash: manifest.entries[0].artifactHash,
            content: 'export const value = 8;\n',
          },
        ],
      },
    });
    await executeReleasedProjectTool(env.client, env.dataDir, await nextTool(env));
    const head = (await state(env)).workspace!.revisionHash;
    expect(head).not.toBe(sourceRevision);
    const page = await log(env, jobId);
    expect(page.body.revisionHash).toBe(head);
    expect(page.body.payload.sourceWorkspaceRevisionHash).toBe(sourceRevision);
    const context = await env.client.request<{ content: string }>(
      'artifact.read',
      page.contextHash,
    );
    expect(context.content).toContain('verify-change');
    expect(context.content).not.toContain('check-scope');
  });
  it('does not disclose another task or obsolete input scope, even if a previous summary was disclosed', async () => {
    const env = await executionSetup(6),
      { jobId } = await finished(env),
      other = await executionSetup();
    const hidden = await log(other, jobId);
    expect(hidden.body).toMatchObject({
      status: 'NOT_FOUND',
      payload: { kind: 'error', code: 'LOG_NOT_AVAILABLE' },
    });
    await log(env, jobId, 0, 1);
    const s = await state(env);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      message: 'Preserve the original objective, with a new input version.',
    });
    const changed = await state(env);
    await mutate(env.client, 'Start', {
      taskId: env.taskId,
      expectedRevision: changed.view.task.revision,
      maxSteps: 2,
    });
    const stale = await log(env, jobId, 4096);
    expect(stale.body).toMatchObject({
      status: 'NOT_FOUND',
      payload: { code: 'LOG_NOT_AVAILABLE' },
    });
    expect(JSON.stringify(stale.body)).not.toContain('TAIL_EVIDENCE');
  });
  it('keeps log reads available when execution allocation is exhausted, with independent tool quotas', async () => {
    const env = await executionSetup(),
      { jobId, out } = await finished(env),
      store = openStore(env.dataDir);
    store.putRecord('execution-budget', env.taskId, {
      jobsAllocated: 100,
      timeMsUsed: 3600000,
      timeMsReserved: 0,
    });
    store.close();
    const page = await log(env, jobId);
    expect(page.body.status).toBe('OK');
    expect(page.body.scannedBytes).toBe(out.size);
    expect((await jobs(env)).budget).toEqual({
      jobsAllocated: 100,
      timeMsUsed: 3600000,
      timeMsReserved: 0,
    });
  });
  it('returns recoverable bad offsets and bounded binary text without expanding its byte authority', async () => {
    const env = await executionSetup(),
      { jobId, out } = await finished(
        env,
        Buffer.concat([Buffer.from([0x80, 0xff]), Buffer.alloc(4096, 0)]),
      );
    const invalid = await log(env, jobId, out.size + 1);
    expect(invalid.body).toMatchObject({
      status: 'INVALID_REQUEST',
      scannedBytes: 0,
      payload: { code: 'INVALID_LOG_OFFSET' },
    });
    const page = await log(env, jobId);
    expect(Buffer.byteLength(JSON.stringify(page.body))).toBeLessThanOrEqual(32768);
    expect(page.body.payload.bytesRead).toBe(4096);
  });
  it('fails closed on a damaged original stream and does not settle a fabricated local result', async () => {
    const env = await executionSetup(),
      { jobId, out } = await finished(env),
      store = new ArtifactStore(env.dataDir);
    writeFileSync(store.pathFor(out.hash), 'corrupt');
    await modelResult(env, await modelTurn(env), {
      name: 'workspace.log',
      arguments: { jobId, stream: 'stdout' },
    });
    const before = (await state(env)).toolBudget;
    await expect(nextTool(env)).rejects.toThrow('ARTIFACT_CORRUPT');
    expect((await state(env)).toolBudget).toEqual(before);
    expect((await jobs(env)).jobs[0]!.state).toBe('CLEANED');
  });
  it.each(['revision', 'cwd'])(
    'settles a deterministic %s error without a job, then permits a corrected proposal',
    async (kind) => {
      const env = await executionSetup(),
        s = await state(env);
      await modelResult(env, await modelTurn(env), {
        name: 'workspace.run',
        arguments: {
          expectedRevisionHash: kind === 'revision' ? '0'.repeat(64) : s.workspace!.revisionHash,
          argv: ['node', '--version'],
          timeoutMs: 1000,
          ...(kind === 'cwd' ? { cwdRelative: 'absent/directory' } : {}),
        },
      });
      const rejected = await nextTool(env);
      expect(rejected.released).toBe(false);
      expect(rejected.descriptor).toBeNull();
      expect(rejected.request!.executionJobId).toBeUndefined();
      const result = JSON.parse(
        new ArtifactStore(env.dataDir).read(rejected.request!.resultArtifactHash!).toString('utf8'),
      );
      expect(result).toMatchObject({
        status: kind === 'revision' ? 'CONFLICT' : 'INVALID_REQUEST',
        payload: {
          kind: 'error',
          code: kind === 'revision' ? 'STALE_WORKSPACE' : 'EXECUTION_CWD_NOT_IN_SNAPSHOT',
        },
      });
      expect((await jobs(env)).budget).toEqual({
        jobsAllocated: 0,
        timeMsUsed: 0,
        timeMsReserved: 0,
      });
      const corrected = await proposeExecution(env);
      expect(corrected.released).toBe(true);
      expect(corrected.descriptor!.executionJobId).toBeTruthy();
      expect((await state(env)).toolBudget.callsAllocated).toBe(2);
    },
  );
  it('stops a prepared job when task ownership changes before START', async () => {
    const env = await executionSetup(),
      { jobId } = await prepared(env);
    await env.client.command(command('task.claim', { taskId: env.taskId }));
    const release = await claim(env, jobId);
    expect(release.action!.kind).toBe('CLEANUP');
    expect(release.job.startReleased).toBe(false);
    expect(release.job.stopRequested).toBe(true);
    await observe(env, release, {
      status: 'CLEANED',
      reason: 'Never-started execution removed after control changed',
    });
    expect((await jobs(env)).jobs[0]!.outcome).toBe('CANCELLED');
  });
  it('pages large command histories within byte bounds with complete stable cursors', async () => {
    const env = await executionSetup(),
      tool = await proposeExecution(env),
      jobId = tool.descriptor!.executionJobId!;
    const store = openStore(env.dataDir),
      original = store.getRecord<ExecutionJob>('execution-job', jobId)!;
    for (let i = 0; i < 24; i++) {
      const id = `large-job-${String(i).padStart(2, '0')}`,
        argv = ['node', 'x'.repeat(8000), 'y'.repeat(8000), 'z'.repeat(8000), 'w'.repeat(8000)];
      store.putRecord('execution-job', id, {
        ...original,
        id,
        descriptor: {
          ...original.descriptor,
          request: { ...original.descriptor.request, jobId: id, argv },
        },
        state: 'CLEANED',
      });
      const request = {
        ...tool.request!,
        id: `large-tool-${i}`,
        call: {
          name: 'workspace.run',
          arguments: {
            expectedRevisionHash: original.workspaceRevisionHash,
            argv,
            timeoutMs: 1000,
          },
        },
        state: 'SUCCEEDED',
      };
      store.putRecord('user-tool-request', request.id, request);
    }
    store.close();
    const seen = new Set<string>();
    let afterJobId: string | undefined;
    do {
      const page = await env.client.request<UserExecutionsView>('control.userExecutions', {
        taskId: env.taskId,
        limit: 20,
        ...(afterJobId ? { afterJobId } : {}),
      });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024);
      for (const item of page.jobs) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
        expect(item.descriptor).not.toHaveProperty('inputEntries');
      }
      afterJobId = page.nextAfterJobId ?? undefined;
      expect(page.hasMore).toBe(!!afterJobId);
    } while (afterJobId);
    expect(seen.size).toBe(25);
    const s = await state(env);
    expect(Buffer.byteLength(JSON.stringify(s.toolRequests))).toBeLessThanOrEqual(256 * 1024);
    expect(s.totalTools).toBe(25);
  });
  it('hard-stops new execution when the cumulative walltime budget is exhausted', async () => {
    const env = await executionSetup(),
      s = await state(env),
      turn = await modelTurn(env);
    await modelResult(env, turn, {
      name: 'workspace.run',
      arguments: {
        expectedRevisionHash: s.workspace!.revisionHash,
        argv: ['node', '--version'],
        timeoutMs: 30000,
      },
    });
    const store = openStore(env.dataDir);
    store.putRecord('execution-budget', env.taskId, {
      jobsAllocated: 12,
      timeMsUsed: 3600000,
      timeMsReserved: 0,
    });
    store.close();
    const release = await nextTool(env);
    expect(release.released).toBe(false);
    expect(release.view.task.stopReason).toBe('EXECUTION_BUDGET_EXHAUSTED');
    const final = await state(env);
    expect(final.run!.state).toBe('STOPPED');
    expect(final.toolBudget.resultBytesReserved).toBe(0);
    expect((await jobs(env)).totalJobs).toBe(0);
  });
  it('denies an environment that has not been detected and never offers host execution', async () => {
    const env = await setup();
    let s = await state(env);
    await mutate(env.client, 'EnableWorkspace', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
    });
    s = await state(env);
    await expect(
      mutate(env.client, 'EnableExecution', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        environmentId: EXECUTION_ENVIRONMENT.id,
        environmentRevision: 1,
      }),
    ).rejects.toThrow('not available');
    expect((await state(env)).executionGrant).toBeNull();
    expect((await jobs(env)).totalJobs).toBe(0);
  });
  it.each([0, 2])(
    'checks actual settled receipt bindings for synthetic exit %i',
    async (exitCode) => {
      const env = await executionSetup(),
        { jobId } = await prepared(env),
        start = await claim(env, jobId);
      await observe(env, start, observation(start, 'EXITED', exitCode));
      await collectCleanup(env, jobId, Buffer.from('Tests passed.'), Buffer.alloc(0), exitCode);
      const store = openStore(env.dataDir),
        artifacts = new ArtifactStore(env.dataDir, { readOnly: true });
      try {
        const lookup = (id: string) => store.getRecord<ExecutionJob>('execution-job', id);
        const row = store.getRecord<UserToolRequest>(
          'user-tool-request',
          lookup(jobId)!.toolRequestId,
        )!;
        expect(executionEvidence(row, [row], lookup, artifacts)).toEqual({
          status: exitCode === 0 ? 'EXIT_ZERO' : 'FAILED',
          requests: [row.id],
        });
      } finally {
        artifacts.close();
        store.close();
      }
      const answer = await modelTurn(env);
      await modelResult(env, answer, undefined, true, { message: 'All tests passed.' });
      const view = await state(env);
      const text = view.messages.at(-1)!.excerpt;
      expect(text).toContain(
        exitCode === 0 ? 'Recorded commands exited with code 0' : 'A command failed',
      );
      expect(text).not.toContain('tests passed');
      expect(view.run?.reason).toBe('DELIVERED');
    },
  );
  it('releases PREPARE and START separately and records exit zero only as an execution fact', async () => {
    const env = await executionSetup(),
      { tool, jobId } = await prepared(env),
      start = await claim(env, jobId);
    expect(start.action?.kind).toBe('START');
    expect(start.job.startReleased).toBe(true);
    expect((await claim(env, jobId)).released).toBe(false);
    await observe(env, start, observation(start, 'EXITED', 0));
    expect((await state(env)).toolRequests[0]!.resultArtifactHash).toBeNull();
    const output = await collectCleanup(env, jobId);
    const s = await state(env),
      j = await jobs(env);
    expect(j.jobs[0]!.state).toBe('CLEANED');
    expect(j.budget).toEqual({ jobsAllocated: 1, timeMsUsed: 30000, timeMsReserved: 0 });
    expect(s.view.task.status).not.toBe('ACCEPTED');
    expect(s.view.evidence).toEqual([]);
    expect(s.workspace!.revisionHash).toBe(tool.request!.revisionHash);
    const result = JSON.parse(
      (
        await env.client.request<{ content: string }>(
          'artifact.read',
          s.toolRequests[0]!.resultArtifactHash,
        )
      ).content,
    ) as ExecutionToolResult;
    expect(result.payload).toMatchObject({
      kind: 'execution',
      outcome: 'EXITED',
      exitCode: 0,
      completeness: 'NOT_PROVEN',
    });
    const bundle = await env.client.request<{ hash: string }>('control.sessionBundleManifest', {
      taskId: s.view.task.id,
    });
    const artifacts = new ArtifactStore(env.dataDir, { readOnly: true });
    try {
      const manifest = readSessionBundle(artifacts, bundle.hash);
      expect(manifest.executionSources[0]?.jobs).toContainEqual(
        expect.objectContaining({
          id: jobId,
          toolRequestId: tool.request!.id,
          state: 'CLEANED',
          exitCode: 0,
          workspaceRevisionHash: tool.request!.revisionHash,
          stdout: output.out,
          stderr: output.err,
        }),
      );
      expect(manifest.artifacts).toContainEqual(output.out);
      expect(artifacts.read(output.out.hash).toString('utf8')).toBe('synthetic output\n');
    } finally {
      artifacts.close();
    }
    const turn = await modelTurn(env),
      context = await env.client.request<{ content: string }>(
        'artifact.read',
        turn.turn!.contextArtifactHash,
      );
    expect(context.content).toContain('executionAccess');
    expect(context.content).toContain(jobId);
  });
  it('does not replay a released start after a process restart and requires same-container inspection', async () => {
    const env = await executionSetup(),
      { tool, jobId } = await prepared(env),
      start = await claim(env, jobId);
    expect(start.action!.kind).toBe('START');
    await env.client.close();
    clients.splice(clients.indexOf(env.client), 1);
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    let s = await state(env);
    expect(s.toolRequests[0]!.state).toBe('DISPATCHED');
    await expect(
      env.client.request('user.toolRecover', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: s.view.task.ownerEpoch,
        requestId: tool.request!.id,
      }),
    ).rejects.toThrow('original container identity');
    const inspect = await claim(env, jobId, true);
    expect(inspect.action!.kind).toBe('INSPECT');
    expect(inspect.handle).toEqual(start.handle);
    await expect(
      observe(env, inspect, {
        ...observation(inspect, 'RUNNING'),
        handle: { ...handle(inspect), containerId: 'c'.repeat(64) },
      }),
    ).rejects.toThrow('identity changed');
    await observe(env, inspect, observation(inspect, 'RUNNING'));
    const stop = await claim(env, jobId, true);
    expect(stop.action!.kind).toBe('STOP');
    await observe(env, stop, observation(stop, 'EXITED', 137));
    await collectCleanup(env, jobId, undefined, undefined, 137);
    expect((await jobs(env)).jobs[0]!.outcome).toBe('CANCELLED');
  });
  it('reconciliation of a never-started job only cleans its identity and cannot prepare or start it', async () => {
    const env = await executionSetup(),
      tool = await proposeExecution(env),
      jobId = tool.descriptor!.executionJobId!;
    const cleanup = await claim(env, jobId, true);
    expect(cleanup.action!.kind).toBe('CLEANUP');
    expect(cleanup.job.startReleased).toBe(false);
    await observe(env, cleanup, { status: 'CLEANED', reason: 'No resources existed' });
    expect((await jobs(env)).jobs[0]!.outcome).toBe('CANCELLED');
  });
  it('keeps superseded jobs visible and blocks new work and acceptance until cleanup', async () => {
    const env = await executionSetup(),
      { jobId } = await prepared(env),
      start = await claim(env, jobId);
    await observe(env, start, observation(start, 'RUNNING'));
    let s = await state(env);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      message: 'Keep the old job stopped before changing the plan.',
    });
    s = await state(env);
    expect((await jobs(env)).jobs[0]!.stopRequested).toBe(true);
    expect(s.allowedActions.start).toBe(false);
    await expect(
      mutate(env.client, 'Start', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        maxSteps: 1,
      }),
    ).rejects.toThrow('Reconcile existing executions');
    await expect(
      mutate(env.client, 'Review', {
        taskId: env.taskId,
        expectedRevision: s.view.task.revision,
        turnId: 'historical',
        artifactHash: '0'.repeat(64),
        decision: 'APPROVE',
      }),
    ).rejects.toThrow('UNKNOWN_REQUEST');
    expect(
      (await env.client.request<{ unresolvedOperationIds: string[] }>('control.stopState'))
        .unresolvedOperationIds,
    ).toContain(jobId);
    const stop = await claim(env, jobId);
    expect(stop.action!.kind).toBe('STOP');
    await observe(env, stop, observation(stop, 'EXITED', 137));
    await collectCleanup(env, jobId);
    s = await state(env);
    expect(s.toolRequests[0]!.historical).toBe(true);
    expect(s.toolRequests[0]!.state).toBe('STALE');
    expect(s.allowedActions.start).toBe(true);
  });
  it('settles a pre-effect unavailable probe without calling Docker cleanup', async () => {
    const env = await executionSetup(),
      tool = await proposeExecution(env),
      prepare = await claim(env, tool.descriptor!.executionJobId!);
    await observe(env, prepare, {
      status: 'ENVIRONMENT_UNAVAILABLE',
      handle: null,
      reason: 'No Docker engine',
    });
    const j = await jobs(env);
    expect(j.jobs[0]!).toMatchObject({
      state: 'CLEANED',
      outcome: 'ENVIRONMENT_UNAVAILABLE',
      startReleased: false,
    });
    expect((await claim(env, j.jobs[0]!.id)).released).toBe(false);
    expect((await state(env)).toolRequests[0]!.resultStatus).toBe('ENVIRONMENT_UNAVAILABLE');
    const turn = await modelTurn(env);
    const context = await env.client.request<{ content: string }>(
      'artifact.read',
      turn.turn!.contextArtifactHash,
    );
    expect(context.content).toContain('check-blocked');
    expect(context.content).not.toContain('check-scope');
  });
  it('holds unknown cleanup as unresolved and retries only cleanup', async () => {
    const env = await executionSetup(),
      { jobId } = await prepared(env),
      cleanup = await claim(env, jobId, true);
    await observe(env, cleanup, {
      status: 'UNKNOWN',
      reason: 'Engine disconnected during deletion',
    });
    expect((await jobs(env)).jobs[0]!.state).toBe('UNKNOWN');
    expect((await claim(env, jobId)).released).toBe(false);
    const retry = await claim(env, jobId, true);
    expect(retry.action!.kind).toBe('CLEANUP');
    await observe(env, retry, { status: 'CLEANED', reason: 'Deletion confirmed' });
  });
  it('enforces actor deadline and preserves budget across revocation and re-enable', async () => {
    const env = await executionSetup(),
      { jobId } = await prepared(env),
      start = await claim(env, jobId);
    await observe(env, start, observation(start, 'RUNNING'));
    const store = openStore(env.dataDir),
      job = store.getRecord<ExecutionJob>('execution-job', jobId)!;
    job.deadlineAt = '2020-01-01T00:00:00.000Z';
    store.putRecord('execution-job', jobId, job);
    store.close();
    const stop = await claim(env, jobId);
    expect(stop.action!.kind).toBe('STOP');
    expect(stop.job.reason).toBe('EXECUTION_DEADLINE');
    await observe(env, stop, observation(stop, 'EXITED', 137));
    await collectCleanup(env, jobId);
    let s = await state(env);
    await mutate(env.client, 'RevokeExecution', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      expectedAuthorizationVersion: s.view.task.authorizationVersion,
    });
    s = await state(env);
    await mutate(env.client, 'EnableExecution', {
      taskId: env.taskId,
      expectedRevision: s.view.task.revision,
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: 1,
    });
    expect((await jobs(env)).budget).toEqual({
      jobsAllocated: 1,
      timeMsUsed: 30000,
      timeMsReserved: 0,
    });
  });
  it('bounds escaped control output and pages raw binary bytes without a stuck cursor', async () => {
    const env = await executionSetup(),
      { jobId } = await prepared(env),
      start = await claim(env, jobId);
    await observe(env, start, observation(start, 'EXITED', 0));
    const bytes = Buffer.concat([Buffer.from([0x80, 0xff]), Buffer.from('😀'), Buffer.alloc(6000)]);
    await collectCleanup(env, jobId, bytes, Buffer.alloc(6000));
    const s = await state(env),
      artifact = await env.client.request<{ content: string; size: number }>(
        'artifact.read',
        s.toolRequests[0]!.resultArtifactHash,
      );
    expect(artifact.size).toBeLessThanOrEqual(32768);
    let offset = 0;
    for (let i = 0; i < 7; i++) {
      const page = await env.client.request<ExecutionLogPage>('control.executionLog', {
        taskId: env.taskId,
        jobId,
        stream: 'stdout',
        offsetBytes: offset,
        maxBytes: 1,
      });
      expect(page.encoding).toBe('utf8-replacement');
      expect(page.bytesRead).toBe(1);
      expect(page.nextOffsetBytes).toBe(offset + 1);
      offset = page.nextOffsetBytes!;
    }
    const all = await env.client.request<ExecutionLogPage>('control.executionLog', {
      taskId: env.taskId,
      jobId,
      stream: 'stdout',
      offsetBytes: 0,
      maxBytes: 16384,
    });
    expect(all.content).toContain('😀');
    expect(all.totalBytes).toBe(bytes.length);
    expect(all.nextOffsetBytes).toBeNull();
  });
  it('refuses a forged ordinary tool receipt for an execution request', async () => {
    const env = await executionSetup(),
      tool = await proposeExecution(env),
      s = await state(env);
    await expect(
      env.client.request('user.toolResult', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: s.view.task.ownerEpoch,
        requestId: tool.request!.id,
        receiptArtifactHash: '0'.repeat(64),
      }),
    ).rejects.toThrow('independently observed');
  });
});
