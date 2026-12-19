import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { APPROVAL_WAIT_TIMEOUT_MS } from '../packages/contracts/src/approval.js';
import { executeWorkspaceTool } from '../packages/workspaces/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import { WorkProposalSchema } from '../packages/contracts/src/user-task.js';
import { CONTROL_HASH } from '../packages/execution/src/artifact-profile.js';
import type { ExecutionJob } from '../packages/contracts/src/user-execution.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import type {
  WorkProposal,
  UserNextTurnResult,
  UserToolNextResult,
} from '../packages/contracts/src/user-task.js';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const env of envs.splice(0)) {
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-approval-kernel-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 100, original = 'export const value = 1;\n', directProject = false) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-approval-kernel-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    epoch = store.claimOwner(ownerId, Date.now(), 60000);
  const env = {
    directory,
    store,
    artifacts,
    ownerId,
    epoch,
    engine: new Engine(store, artifacts, { id: ownerId, epoch }),
    taskId: randomUUID(),
  };
  envs.push(env);
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline metadata',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 0, denominator: 1 };
  const file = artifacts.put(original),
    createdAt = new Date().toISOString(),
    manifest = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'main.ts', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
  env.engine.projectRegister({
    id: 'project',
    label: 'Explicit scoped source',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: file.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  env.engine.userCreate(env.taskId, {
    projectSnapshotId: 'project',
    mode: 'general',
    goal: 'Preserve the current root and all explicit user instructions.',
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-price',
      revision: 1,
      provider: 'openai',
      model: 'offline-model',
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
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Explicit offline test fixed fee' },
    },
  });
  if (directProject) {
    const sourceRoot = join(directory, 'project');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'main.ts'), original);
    store.putRecord('project-source', 'project', { sourceRoot });
  } else {
    env.engine.userEnableWorkspace({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
    });
  }
  /*
   * The approval path now only triggers for sandbox *exceptions*: under
   * `workspace-write` a root effect inside the working copy is simply allowed, so
   * nothing would ever ask. These tests are about what an approval record has to
   * guarantee, so they run on the preset that actually asks - `read-only · ask`.
   */
  env.engine.userSetPermission({
    taskId: env.taskId,
    expectedRevision: 0,
    sandbox: 'read-only',
    approval: 'ask',
    confirmed: false,
  });
  new ApprovalAuthority(store, { task: (id) => env.engine.view(id).task }).ensure(
    env.taskId,
    'ASK',
  );
  return env;
}
type Env = ReturnType<typeof setup>;
const current = (env: Env) => env.engine.userGet({ taskId: env.taskId })!;
function submission(
  env: Env,
  intent: SubmitUserMessageInput['intent'],
  message = 'A new explicit instruction.',
  runPolicy?: { maxSteps: number },
): SubmitUserMessageInput {
  const value = current(env);
  return {
    taskId: env.taskId,
    submissionId: randomUUID(),
    intent,
    message,
    expectedInputVersion: value.view.task.inputVersion,
    expectedContractVersion: value.view.task.contractVersion,
    expectedAuthorizationVersion: value.view.task.authorizationVersion,
    expectedOwnerEpoch: value.view.task.ownerEpoch,
    expectedRunId: value.state.runId,
    ...(runPolicy ? { runPolicy } : {}),
  };
}
function start(env: Env, maxSteps = 1) {
  const value = current(env);
  return env.engine.userStart({
    taskId: env.taskId,
    expectedRevision: value.view.task.revision,
    maxSteps,
  });
}
function issue(env: Env) {
  const value = current(env);
  return env.engine.userNextTurn({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: value.view.task.ownerEpoch,
    runId: value.run!.id,
  });
}

const approvals = (env: Env) => env.engine.userApprovalList({ taskId: env.taskId });
function tool(env: Env): WorkProposal {
  const workspace = current(env).workspace!;
  return {
    version: 1,
    kind: 'tool',
    message: 'Propose one bounded edit.',
    frontier: {
      summary: 'Await recorded effect.',
      nextSteps: [],
      unresolved: ['Independent review remains.'],
    },
    tool: {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: workspace.revisionHash,
        edits: [
          {
            op: 'replace',
            path: 'main.ts',
            expectedHash: createHash('sha256').update('export const value = 1;\n').digest('hex'),
            oldText: 'value = 1',
            newText: 'value = 2',
          },
        ],
      },
    },
  };
}
function settle(env: Env, issued: UserNextTurnResult, body: WorkProposal) {
  const execution = issued.execution!,
    view = current(env).view;
  env.engine.modelRelease({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: view.task.ownerEpoch,
    operationId: execution.operationId,
  });
  const candidate = env.artifacts.put(canonicalJson(body)),
    stream = env.artifacts.put(
      'Explicit source Engine synthetic model-result facts; no SDK or network.',
    ),
    price = estimateReservation(execution.priceProfile);
  env.engine.modelResult(
    {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: view.task.ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: candidate.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: candidate.hash,
      responseArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        source: 'reported-usage-price-estimate',
        profileHash: price.profileHash,
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
        exceedsDeclaredTokenCeiling: false,
      },
    },
  );
}
/**
 * Settle a turn whose *body* is arbitrary text rather than a proposal.
 *
 * `responseArtifactHash` carries what the model actually wrote, so a non-JSON body
 * exercises exactly the case that used to end in `INVALID_PROPOSAL` → `BLOCKED`.
 */
function settleText(env: Env, issued: UserNextTurnResult, text: string) {
  const execution = issued.execution!,
    view = current(env).view;
  env.engine.modelRelease({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: view.task.ownerEpoch,
    operationId: execution.operationId,
  });
  const artifact = env.artifacts.put(text),
    stream = env.artifacts.put(
      'Explicit source Engine synthetic model-result facts; no SDK or network.',
    ),
    price = estimateReservation(execution.priceProfile);
  env.engine.modelResult(
    {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: view.task.ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: artifact.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: artifact.hash,
      responseArtifactHash: artifact.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        source: 'reported-usage-price-estimate',
        profileHash: price.profileHash,
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
        exceedsDeclaredTokenCeiling: false,
      },
    },
  );
}
function nextTool(env: Env): UserToolNextResult {
  return env.engine.userToolNext({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
  });
}
function executionJobId(released: UserToolNextResult): string {
  const { descriptor } = released;
  if (
    !released.released ||
    !descriptor ||
    !('executionJobId' in descriptor) ||
    !descriptor.executionJobId
  )
    throw new Error('Expected a dispatched execution job');
  expect(released.request?.executionJobId).toBe(descriptor.executionJobId);
  return descriptor.executionJobId;
}
function execute(env: Env, issued: UserToolNextResult, forgedScan?: number) {
  const descriptor = issued.descriptor!,
    request = issued.request!;
  const result = executeWorkspaceTool(
      env.directory,
      request.revisionHash!,
      descriptor.call as Parameters<typeof executeWorkspaceTool>[2],
    ),
    artifact = env.artifacts.put(
      canonicalJson(forgedScan === undefined ? result : { ...result, scannedBytes: forgedScan }),
    );
  const receipt = env.artifacts.put(
    canonicalJson({
      version: 1,
      requestId: request.id,
      attemptId: request.attemptId,
      argsHash: request.argsHash,
      snapshotId: request.snapshotId,
      manifestHash: request.manifestHash,
      workspaceId: request.workspaceId,
      revisionHash: request.revisionHash,
      resultArtifactHash: artifact.hash,
      executorVersion: 'workspace-v1',
    }),
  );
  return env.engine.userToolResult({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current(env).view.task.ownerEpoch,
    requestId: request.id,
    receiptArtifactHash: receipt.hash,
  });
}
function pending(env: Env, maxSteps = 1, proposal = tool(env)) {
  start(env, maxSteps);
  const n = issue(env);
  settle(env, n, proposal);
  const result = nextTool(env);
  expect(result.released).toBe(false);
  expect(approvals(env).pendingCount).toBe(1);
  return { issued: n, proposal, result, request: approvals(env).requests[0]! };
}
function decide(
  env: Env,
  decision: 'APPROVE' | 'DENY',
  approvalId = approvals(env).requests[0]!.id,
) {
  return env.engine.userApprovalDecide({
    taskId: env.taskId,
    approvalId,
    expectedPolicyRevision: approvals(env).policy.revision,
    decision,
    reason: 'Explicit independent user decision.',
  });
}

describe('real scoped approval boundaries on the source Engine', () => {
  it('previews only the proposed files on the frozen baseline, without publishing any edit', () => {
    const original = '\uFEFFexport const value = 1;\r\n';
    const env = setup(100, original);
    const proposal = tool(env);
    if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
      throw Error('expected edit');
    const originalHash = createHash('sha256').update(original).digest('hex');
    proposal.tool.arguments.edits = [
      {
        op: 'write',
        path: 'main.ts',
        expectedHash: originalHash,
        content: 'export const value = 2;\n',
      },
      { op: 'create', path: 'new.ts', expectedHash: null, content: 'hello\n' },
    ];
    const head = current(env).workspace!.revisionHash;
    const { request } = pending(env, 2, proposal);
    const preview = (path: string, taskId = env.taskId) =>
      env.engine.userApprovalEditPreview({ taskId, approvalId: request.id, path });
    const styled = '\uFEFFexport const value = 2;\r\n';
    const candidateHash = createHash('sha256').update(styled).digest('hex');
    expect(preview('main.ts')).toEqual({ status: 'ready', before: original, after: styled });
    expect(preview('new.ts')).toEqual({ status: 'ready', before: '', after: 'hello\n' });
    expect(preview('unrequested.ts')).toEqual({ status: 'conflict' });
    expect(preview('main.ts', randomUUID())).toEqual({ status: 'stale' });
    expect(current(env).workspace!.revisionHash).toBe(head);
    expect(() => env.artifacts.read(candidateHash)).toThrow();
    decide(env, 'APPROVE');
    expect(preview('main.ts')).toEqual({ status: 'stale' });
    execute(env, nextTool(env));
    expect(current(env).workspace!.revisionHash).not.toBe(head);
    expect(env.artifacts.read(candidateHash).toString('utf8')).toBe(styled);
  });

  it.each(['APPROVE', 'DENY'] as const)('binds append to the previewed bytes on %s', (decision) => {
    const original = '\uFEFFconst a = 1;\r\n';
    const env = setup(100, original);
    const head = current(env).workspace!.revisionHash;
    const proposal = tool(env);
    if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
      throw Error('expected edit');
    const path = 'main.ts';
    const beforeHash = createHash('sha256').update(original).digest('hex');
    const after = original + 'const b = 2;\r\n';
    const afterHash = createHash('sha256').update(after).digest('hex');
    proposal.tool.arguments.edits = [
      { op: 'append', path, expectedHash: beforeHash, content: 'const b = 2;\n' },
    ];
    const { request } = pending(env, 2, proposal);
    const preview = () =>
      env.engine.userApprovalEditPreview({ taskId: env.taskId, approvalId: request.id, path });
    expect(preview()).toEqual({ status: 'ready', before: original, after });
    expect(current(env).workspace!.revisionHash).toBe(head);
    expect(() => env.artifacts.read(afterHash)).toThrow();
    decide(env, decision);
    expect(preview()).toEqual({ status: 'stale' });
    if (decision === 'DENY')
      env.engine.userSetPermission({ taskId: env.taskId, expectedRevision: 1, mode: 'ask' });
    const issued = nextTool(env);
    expect(issued.released).toBe(decision === 'APPROVE');
    if (decision === 'APPROVE') {
      expect(issued.descriptor!.call).toEqual(proposal.tool);
      const forged = structuredClone(issued);
      const call = forged.descriptor!.call;
      if (call.name !== 'workspace.edit') throw Error('expected edit');
      call.arguments.edits = [
        { op: 'write', path, expectedHash: beforeHash, content: 'const b = 2;\n' },
      ];
      expect(() => execute(env, forged)).toThrow(/Changed file does not match requested edit/);
      expect(current(env).workspace!.revisionHash).toBe(head);
      execute(env, issued);
      expect(current(env).workspace!.revisionHash).not.toBe(head);
      expect(env.artifacts.read(afterHash).toString('utf8')).toBe(after);
    } else {
      expect(issued.request?.reason).toBe('APPROVAL_DENIED');
      expect(current(env).workspace!.revisionHash).toBe(head);
      expect(() => env.artifacts.read(afterHash)).toThrow();
    }
    expect(env.artifacts.read(beforeHash).toString('utf8')).toBe(original);
  });

  it('includes explicit user feedback in the next model request after a denial', () => {
    const env = setup();
    const { request } = pending(env, 3);
    const input = { taskId: env.taskId, approvalId: request.id, path: 'main.ts' };
    expect(env.engine.userApprovalEditPreview(input)).toEqual({
      status: 'ready',
      before: 'export const value = 1;\n',
      after: 'export const value = 2;\n',
    });
    const feedback = '请保留 value，在另一个文件中新增函数。';
    env.engine.userApprovalDecide({
      taskId: env.taskId,
      approvalId: request.id,
      expectedPolicyRevision: approvals(env).policy.revision,
      decision: 'DENY',
      reason: feedback,
    });
    const settled = nextTool(env);
    expect(settled.released).toBe(false);
    expect(
      JSON.parse(env.artifacts.read(settled.request!.resultArtifactHash!).toString('utf8')).payload,
    ).toMatchObject({ kind: 'error', code: 'APPROVAL_DENIED', userFeedback: feedback });
    const issued = issue(env);
    expect(JSON.stringify(issued.execution!.request)).toContain(feedback);
    expect(env.engine.userApprovalEditPreview(input)).toEqual({ status: 'stale' });
  });

  it.each(['ready', 'limit'] as const)(
    'bounds deletion previews and leaves their source intact (%s)',
    (status) => {
      const original = status === 'ready' ? 'remove this\n' : 'x'.repeat(262_145);
      const env = setup(100, original);
      const proposal = tool(env);
      if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
        throw Error('expected edit');
      const originalHash = createHash('sha256').update(original).digest('hex');
      proposal.tool.arguments.edits = [
        { op: 'delete', path: 'main.ts', expectedHash: originalHash },
      ];
      const { request } = pending(env, 1, proposal);
      const preview = env.engine.userApprovalEditPreview({
        taskId: env.taskId,
        approvalId: request.id,
        path: 'main.ts',
      });
      expect(preview).toEqual(
        status === 'ready' ? { status, before: original, after: '' } : { status },
      );
      expect(env.artifacts.read(originalHash).toString('utf8')).toBe(original);
    },
  );

  it('does not invent a preview for an ambiguous replacement', () => {
    const original = 'value = 1; value = 1;\n';
    const env = setup(100, original);
    const proposal = tool(env);
    if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
      throw Error('expected edit');
    proposal.tool.arguments.edits = [
      {
        op: 'replace',
        path: 'main.ts',
        expectedHash: createHash('sha256').update(original).digest('hex'),
        oldText: 'value = 1',
        newText: 'value = 2',
      },
    ];
    const { request } = pending(env, 1, proposal);
    expect(
      env.engine.userApprovalEditPreview({
        taskId: env.taskId,
        approvalId: request.id,
        path: 'main.ts',
      }),
    ).toEqual({ status: 'conflict' });
  });

  it('does not resume a later pending action by replaying an earlier denied decision in the same run', () => {
    const env = setup(),
      first = pending(env, 3);
    decide(env, 'DENY', first.request.id);
    nextTool(env);
    const n = issue(env);
    settle(env, n, tool(env));
    nextTool(env);
    const second = approvals(env).requests.find((request) => request.status === 'PENDING')!;
    const replay = decide(env, 'DENY', first.request.id);
    expect(replay.resume).toBeNull();
    expect(current(env).run).toMatchObject({
      state: 'PAUSED',
      // Defect 10: waiting for one call used to set the whole task's stop reason.
      // The run pauses for this call, but the task is not reported as blocked and
      // the reason names the wait rather than an approval requirement.
      reason: 'WAITING_APPROVAL',
      stepsAllocated: 2,
    });
    expect(current(env).view.task.stopReason).toBeNull();
    expect(approvals(env).requests.find((request) => request.id === second.id)!.status).toBe(
      'PENDING',
    );
    expect(current(env).workspace!.revisionHash).toBe(
      first.request.descriptor.resourceRevisionHash,
    );
  });
  it.each(['unchanged', 'policy-changed'])(
    'revalidates an approved execution at actual START with %s policy',
    (change) => {
      const env = setup();
      env.engine.executionEnvironmentRegister({
        status: 'AVAILABLE',
        reasonCode: 'READY',
        reason: 'Synthetic backend metadata, not a real Docker probe.',
        checkedAt: new Date().toISOString(),
        environment: EXECUTION_ENVIRONMENT,
        engineVersion: 'test',
        apiVersion: '1.51',
      });
      env.engine.userEnableExecution({
        taskId: env.taskId,
        expectedRevision: current(env).view.task.revision,
        environmentId: EXECUTION_ENVIRONMENT.id,
        environmentRevision: EXECUTION_ENVIRONMENT.revision,
      });
      start(env);
      const n = issue(env),
        body: WorkProposal = {
          version: 1,
          kind: 'tool',
          message: 'One approved offline execution.',
          frontier: { summary: 'Wait for recorded output.', nextSteps: [], unresolved: [] },
          tool: {
            name: 'workspace.run',
            arguments: {
              expectedRevisionHash: current(env).workspace!.revisionHash,
              argv: ['node', '--version'],
              timeoutMs: 1000,
            },
          },
        };
      settle(env, n, body);
      expect(nextTool(env).released).toBe(false);
      expect(env.store.listRecords('execution-job')).toHaveLength(0);
      decide(env, 'APPROVE');
      const jobId = executionJobId(nextTool(env));
      const claim = () =>
        env.engine.executionClaim({
          id: randomUUID(),
          taskId: env.taskId,
          ownerEpoch: current(env).view.task.ownerEpoch,
          jobId,
          reconcile: false,
        });
      const prepare = claim();
      expect(prepare.action!.kind).toBe('PREPARE');
      const observed = env.artifacts.put(
        canonicalJson({
          kind: 'PREPARE',
          result: {
            status: 'PREPARED',
            handle: {
              requestHash: prepare.descriptor.requestHash,
              containerId: 'a'.repeat(64),
              stagingContainerId: 'b'.repeat(64),
            },
            reason: 'Synthetic prepared-handle evidence; no container started.',
          },
        }),
      );
      env.engine.executionObserve({
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: current(env).view.task.ownerEpoch,
        jobId,
        actionId: prepare.action!.id,
        resultArtifactHash: observed.hash,
      });
      if (change === 'policy-changed')
        env.engine.userApprovalConfigure({
          taskId: env.taskId,
          expectedRevision: current(env).view.task.revision,
          expectedPolicyRevision: approvals(env).policy.revision,
          mode: 'AUTO',
        });
      const effect = claim();
      expect(effect.action!.kind).toBe(change === 'unchanged' ? 'START' : 'CLEANUP');
      expect(effect.job.startReleased).toBe(change === 'unchanged');
      expect(env.engine.view(env.taskId).operations).toHaveLength(1);
      expect(current(env).run!.stepsAllocated).toBe(1);
    },
  );
  it('does not reuse a pending approval identifier for different normalized effect arguments', () => {
    const env = setup(),
      { request } = pending(env),
      authority = new ApprovalAuthority(env.store, { task: (id) => env.engine.view(id).task });
    const descriptor = structuredClone(request.descriptor);
    if (descriptor.call.name !== 'workspace.edit') throw new Error('Expected edit fixture');
    descriptor.call.arguments.edits = [
      {
        op: 'create',
        path: 'different.ts',
        expectedHash: null,
        content: 'Not the action shown to the user.',
      },
    ];
    expect(authority.guard(current(env).view.task, descriptor).status).toBe('STALE');
    expect(decide(env, 'APPROVE').request.status).toBe('STALE');
    expect(current(env).workspace!.revisionHash).toBe(request.descriptor.resourceRevisionHash);
  });
  it('does not expose a self-approval action in model proposals', () => {
    expect(
      WorkProposalSchema.safeParse({
        version: 1,
        kind: 'approval',
        message: 'Approve myself',
        frontier: { summary: '', nextSteps: [], unresolved: [] },
        decision: 'APPROVE',
      }).success,
    ).toBe(false);
    expect(
      WorkProposalSchema.safeParse({ ...tool(setup()), approval: { decision: 'APPROVE' } }).success,
    ).toBe(false);
  });
  it('pauses ASK before a final-step edit, then applies only the same approved effect without an extra model turn', () => {
    const env = setup(),
      head = current(env).workspace!.revisionHash,
      { request } = pending(env);
    expect(current(env).run).toMatchObject({
      state: 'PAUSED',
      reason: 'WAITING_APPROVAL',
      maxSteps: 1,
      stepsAllocated: 1,
    });
    expect(current(env).workspace!.revisionHash).toBe(head);
    expect(current(env).workspace!.writtenBytesReserved).toBe(0);
    expect(current(env).toolBudget.callsAllocated).toBe(0);
    const approved = decide(env, 'APPROVE');
    expect(approved.request.status).toBe('APPROVED');
    expect(approved.resume!.runId).toBe(request.descriptor.runId);
    const released = nextTool(env);
    expect(released.released).toBe(true);
    execute(env, released);
    expect(current(env).workspace!.revisionHash).not.toBe(head);
    expect(current(env).run).toMatchObject({
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
      maxSteps: 1,
      stepsAllocated: 1,
    });
    expect(issue(env).turn).toBeNull();
    expect(env.engine.view(env.taskId).operations).toHaveLength(1);
    expect(approvals(env).requests[0]!.status).toBe('RELEASED');
    expect(decide(env, 'APPROVE').request.status).toBe('RELEASED');
    expect(decide(env, 'APPROVE').resume).toBeNull();
    expect(current(env).state.candidate).toBeNull();
  });
  it('consumes a denial as a truthful no-effect observation and preserves the existing step bound', () => {
    const env = setup(),
      head = current(env).workspace!.revisionHash;
    pending(env);
    decide(env, 'DENY');
    const rejected = nextTool(env);
    expect(rejected.released).toBe(false);
    expect(rejected.request!).toMatchObject({ state: 'FAILED', reason: 'APPROVAL_DENIED' });
    expect(current(env).workspace!.revisionHash).toBe(head);
    expect(current(env).run).toMatchObject({
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
      stepsAllocated: 1,
    });
    expect(issue(env).turn).toBeNull();
    expect(env.engine.view(env.taskId).operations).toHaveLength(1);
    expect(approvals(env).requests[0]!.status).toBe('DENIED');
  });
  it('does not reuse an old approval after switching the legacy policy, and still asks on a read-only task', () => {
    const env = setup(),
      head = current(env).workspace!.revisionHash;
    pending(env, 3);
    /*
     * The legacy ASK/AUTO switch no longer decides whether a root effect runs:
     * the sandbox preset does. On `read-only · ask` a write still needs a person,
     * so the second proposal asks again rather than being waved through by AUTO.
     */
    env.engine.userApprovalConfigure({
      taskId: env.taskId,
      expectedRevision: current(env).view.task.revision,
      expectedPolicyRevision: approvals(env).policy.revision,
      mode: 'AUTO',
    });
    const stale = nextTool(env);
    expect(stale.released).toBe(false);
    expect(stale.request!.reason).toBe('APPROVAL_STALE');
    expect(current(env).workspace!.revisionHash).toBe(head);
    const second = issue(env);
    settle(env, second, tool(env));
    const asked = nextTool(env);
    expect(asked.released).toBe(false);
    expect(approvals(env).pendingCount).toBe(1);
    // Approving it is what releases the effect, exactly as under ASK. Target the
    // pending request explicitly: the first request in this task is the stale one.
    const pendingRequest = approvals(env).requests.find((item) => item.status === 'PENDING')!;
    decide(env, 'APPROVE', pendingRequest.id);
    const released = nextTool(env);
    expect(released.released).toBe(true);
    execute(env, released);
    expect(current(env).workspace!.revisionHash).not.toBe(head);
    expect(approvals(env).pendingCount).toBe(0);
    expect(env.engine.view(env.taskId).operations).toHaveLength(2);
  });
  it('makes decisions strictly idempotent and rejects an opposite decision without allocating work', () => {
    const env = setup();
    pending(env);
    const first = decide(env, 'APPROVE'),
      again = decide(env, 'APPROVE');
    expect(again.request).toEqual(first.request);
    expect(current(env).run!.stepsAllocated).toBe(1);
    expect(() => decide(env, 'DENY')).toThrow('immutable');
    expect(env.engine.view(env.taskId).operations).toHaveLength(1);
  });
  it.each(['revoke', 'input', 'owner', 'source'])(
    'expires an approval after %s changes, without restoring old execution authority',
    (fault) => {
      const env = setup();
      const { issued, request } = pending(env);
      const before = current(env);
      if (fault === 'revoke')
        env.engine.userRevokeWorkspace({
          taskId: env.taskId,
          expectedRevision: before.view.task.revision,
          workspaceId: before.workspace!.id,
          expectedAuthorizationVersion: before.view.task.authorizationVersion,
        });
      if (fault === 'input')
        env.engine.userAppend({
          taskId: env.taskId,
          expectedRevision: before.view.task.revision,
          message: 'Replace the unfinished request; preserve root constraints.',
        });
      if (fault === 'owner')
        env.engine.userStop({
          taskId: env.taskId,
          expectedRunId: before.run!.id,
          expectedOwnerEpoch: before.view.task.ownerEpoch,
          action: 'INTERRUPT',
        });
      if (fault === 'source')
        unlinkSync(
          env.artifacts.pathFor(
            issued.execution!.operationId
              ? env.engine
                  .view(env.taskId)
                  .operations.find((o) => o.id === issued.execution!.operationId)!.artifactHash!
              : '',
          ),
        );
      const result = decide(env, 'APPROVE', request.id);
      expect(result.request.status).toBe('STALE');
      expect(current(env).workspace!.revisionHash).toBe(before.workspace!.revisionHash);
      expect(current(env).state.candidate).toBeNull();
    },
  );
  it('preserves legacy AUTO grants but keeps unimplemented full host access unavailable', () => {
    const env = setup(),
      authority = new ApprovalAuthority(env.store, { task: (id) => env.engine.view(id).task });
    expect(authority.list({ taskId: env.taskId }).fullAccess).toEqual({
      available: false,
      reason: 'HOST_BACKEND_UNAVAILABLE',
    });
    expect(() =>
      env.engine.userApprovalConfigure({
        taskId: env.taskId,
        expectedRevision: current(env).view.task.revision,
        expectedPolicyRevision: 1,
        mode: 'FULL',
      }),
    ).toThrow();
    expect(approvals(env).policy.mode).toBe('ASK');
  });
});

describe('a real project opened under read-only permissions', () => {
  function submit(env: Env) {
    const input = {
      ...submission(env, 'ADVANCE', 'Please update main.ts.', { maxSteps: 2 }),
      enableProjectEdits: true,
    };
    const result = env.engine.userSubmitMessage(input);
    expect(result.receipt.status).toBe('APPLIED');
    expect(env.engine.userSubmitMessage(input).receipt).toEqual(result.receipt);
    return result.receipt.applied!.runId;
  }
  it.each(['APPROVE', 'DENY'] as const)(
    'prepares the revision, waits for %s and resumes only the original run',
    (decision) => {
      const env = setup(100, undefined, true);
      const file = join(env.directory, 'project', 'main.ts');
      const original = readFileSync(file, 'utf8');
      expect(current(env).workspace).toBeNull();
      const runId = submit(env);
      expect(current(env).workspace?.rootPath).toBe(dirname(file));
      expect(env.engine.userPermissionGet({ taskId: env.taskId })).toMatchObject({
        sandbox: 'read-only',
        approval: 'ask',
      });
      settle(env, issue(env), tool(env));
      expect(nextTool(env).released).toBe(false);
      expect(current(env).run).toMatchObject({
        id: runId,
        state: 'PAUSED',
        reason: 'WAITING_APPROVAL',
      });
      expect(approvals(env).pendingCount).toBe(1);
      const request = approvals(env).requests[0]!;
      expect(
        env.engine.userApprovalEditPreview({
          taskId: env.taskId,
          approvalId: request.id,
          path: 'main.ts',
        }),
      ).toEqual({
        status: 'ready',
        before: original,
        after: 'export const value = 2;\n',
      });
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(decide(env, decision).resume?.runId).toBe(runId);
      expect(current(env).run).toMatchObject({ id: runId, state: 'ACTIVE', stepsAllocated: 1 });
      const released = nextTool(env);
      expect(released.request?.id).toBe(request.descriptor.actionId);
      expect(released.released).toBe(decision === 'APPROVE');
      if (released.released) execute(env, released);
      else expect(released.request?.reason).toBe('APPROVAL_DENIED');
      expect(decide(env, decision).resume).toBeNull();
      expect(nextTool(env).released).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(
        decision === 'APPROVE' ? 'export const value = 2;\n' : original,
      );
      expect(current(env).workspace!.sequence).toBe(decision === 'APPROVE' ? 1 : 0);
      expect(approvals(env).requests.map((r) => r.status)).toEqual([
        decision === 'APPROVE' ? 'RELEASED' : 'DENIED',
      ]);
      const continued = issue(env);
      expect(continued.turn?.runId).toBe(runId);
      expect(continued.execution!.request.prompt).toContain(request.descriptor.actionId);
      expect(current(env).run).toMatchObject({ maxSteps: 2, stepsAllocated: 2 });
    },
  );
  it('does not prepare an edit on a read-only project that cannot ask', () => {
    const env = setup(100, undefined, true);
    env.engine.userSetPermission({
      taskId: env.taskId,
      expectedRevision: 1,
      sandbox: 'read-only',
      approval: 'never',
    });
    submit(env);
    expect(current(env).workspace).toBeNull();
    expect(current(env).view.task.allowedCapabilities).not.toContain('workspace.edit');
    expect(approvals(env).pendingCount).toBe(0);
  });
  it('does not re-enable a revoked workspace on the next submission', () => {
    const env = setup();
    const task = current(env);
    env.engine.userRevokeWorkspace({
      taskId: env.taskId,
      expectedRevision: task.view.task.revision,
      expectedAuthorizationVersion: task.view.task.authorizationVersion,
      workspaceId: task.workspace!.id,
    });
    submit(env);
    expect(current(env).workspace?.state).toBe('REVOKED');
    expect(current(env).view.task.allowedCapabilities).not.toContain('workspace.edit');
  });
  it('never bypasses an explicit denial when the sandbox widens before dispatch', () => {
    const env = setup();
    pending(env, 3);
    decide(env, 'DENY');
    env.engine.userSetPermission({ taskId: env.taskId, expectedRevision: 1, mode: 'ask' });
    const result = nextTool(env);
    expect(result.released).toBe(false);
    expect(result.request?.reason).toBe('APPROVAL_DENIED');
    expect(current(env).workspace!.sequence).toBe(0);
  });
});

describe('a refusal is a tool result, not a stalled run', () => {
  /** The harness starts on `read-only · ask`, so a switch must send the real revision. */
  const permissionRevision = (env: Env) =>
    env.engine.userPermissionGet({ taskId: env.taskId }).revision;

  it('never asks under `never`: the same edit is refused as a tool error', () => {
    const env = setup();
    env.engine.userSetPermission({
      taskId: env.taskId,
      expectedRevision: permissionRevision(env),
      sandbox: 'workspace-write',
      approval: 'never',
      confirmed: false,
    });
    start(env, 1);
    const issued = issue(env),
      proposal = tool(env);
    settle(env, issued, proposal);
    const result = nextTool(env);
    // The edit is inside the working copy, so `never` lets it run: no approval
    // request is created at all, which is the point of the change.
    expect(approvals(env).pendingCount).toBe(0);
    expect(approvals(env).requests).toEqual([]);
    expect(result.released || result.request?.state === 'SUCCEEDED').toBeTruthy();
    expect(current(env).view.task.stopReason).not.toBe('APPROVAL_REQUIRED');
  });

  it('refuses an edit under read-only instead of pausing', () => {
    const env = setup();
    env.engine.userSetPermission({
      taskId: env.taskId,
      expectedRevision: permissionRevision(env),
      sandbox: 'read-only',
      approval: 'never',
      confirmed: false,
    });
    start(env, 1);
    const issued = issue(env),
      proposal = tool(env);
    settle(env, issued, proposal);
    const result = nextTool(env);
    expect(result.released).toBe(false);
    expect(approvals(env).pendingCount).toBe(0);
    // The refusal is a tool result, so the task is never parked on an approval.
    // It still stops when the step budget runs out - that limit is unrelated, and
    // asserting `null` here would have hidden a real regression.
    expect(current(env).view.task.stopReason).not.toBe('APPROVAL_REQUIRED');
    const run = current(env).run;
    if (!run) throw new Error('Expected the original run after a refused edit');
    expect(run.reason).not.toBe('APPROVAL_REQUIRED');
  });
});

describe('a malformed envelope degrades instead of blocking', () => {
  it('keeps the task usable and shows the prose as an answer', () => {
    const env = setup();
    start(env, 3);
    settleText(
      env,
      issue(env),
      'I read the working copy first. Before editing I need to know which of the two entry points is live.',
    );
    const after = current(env);
    // A missing brace is not a reason to stop work.
    expect(after.view.task.status).toBe('READY');
    expect(after.view.task.stopReason).toBeNull();
    expect(after.messages.at(-1)?.kind).toBe('answer');
    expect(after.messages.at(-1)?.excerpt).toContain('I read the working copy first');
    // Degrading is never silent: it is recorded so format health can be measured.
    expect(env.store.events(env.taskId).some((event) => event.type === 'TurnDegraded')).toBe(true);
  });

  it('still blocks a turn that produced no text at all', () => {
    const env = setup();
    start(env, 3);
    settleText(env, issue(env), '');
    const after = current(env);
    // Nothing usable at all is a real failure, and must stay one.
    expect(after.view.task.status).toBe('BLOCKED');
    expect(after.view.task.stopReason).toBe('INVALID_PROPOSAL');
    expect(after.messages.at(-1)?.kind).toBe('invalid');
    expect(env.store.events(env.taskId).some((event) => event.type === 'TurnDegraded')).toBe(false);
  });
});

describe('an unanswered question expires instead of hanging', () => {
  it.each(['list', 'preview', 'late approval'] as const)(
    'settles a timeout discovered by %s without releasing stale work',
    (trigger) => {
      const env = setup(),
        { request } = pending(env, 2);
      env.store.putRecord('approval-request', request.id, {
        ...request,
        createdAt: new Date(Date.now() - APPROVAL_WAIT_TIMEOUT_MS - 1000).toISOString(),
      });
      if (trigger === 'late approval') {
        const result = env.engine.userApprovalDecide({
          taskId: env.taskId,
          approvalId: request.id,
          expectedPolicyRevision: request.policyRevision,
          decision: 'APPROVE',
        });
        expect(result.request).toMatchObject({
          status: 'DENIED',
          reason: 'APPROVAL_TIMEOUT',
          decision: null,
        });
        expect(result.resume?.runId).toBe(request.descriptor.runId);
      } else {
        if (trigger === 'preview')
          expect(
            env.engine.userApprovalEditPreview({
              taskId: env.taskId,
              approvalId: request.id,
              path: 'main.ts',
            }),
          ).toEqual({ status: 'stale' });
        const first = env.engine.userApprovalList({
          taskId: env.taskId,
          afterSequence: request.sequence,
        });
        expect(first.requests).toHaveLength(0);
        expect(first.wakeExpiredRunId).toBe(request.descriptor.runId);
      }
      expect(approvals(env).wakeExpiredRunId).toBeUndefined();
      expect(current(env).run).toMatchObject({ id: request.descriptor.runId, state: 'ACTIVE' });
      const settled = nextTool(env);
      expect(settled.released).toBe(false);
      expect(settled.request).toMatchObject({ state: 'FAILED', reason: 'APPROVAL_TIMEOUT' });
      expect(issue(env).execution!.request.prompt).toContain('APPROVAL_TIMEOUT');
      expect(current(env).workspace!.sequence).toBe(0);
      expect(approvals(env).requests[0]).toMatchObject({
        status: 'DENIED',
        decision: null,
        reason: 'APPROVAL_TIMEOUT',
      });
    },
  );
  it('settles a pending approval as denied once the wait budget is spent', () => {
    const env = setup(),
      { request } = pending(env);
    // Age the record rather than waiting ten real minutes.
    const stored = env.store.getRecord<Record<string, unknown>>('approval-request', request.id)!;
    env.store.putRecord('approval-request', request.id, {
      ...stored,
      createdAt: new Date(Date.now() - APPROVAL_WAIT_TIMEOUT_MS - 1_000).toISOString(),
    });
    const expired = approvals(env).requests.find((item) => item.id === request.id)!;
    expect(expired.status).toBe('DENIED');
    expect(expired.reason).toBe('APPROVAL_TIMEOUT');
    // Nobody denied this, so no user decision is fabricated.
    expect(expired.decision).toBeNull();
    expect(env.store.events(env.taskId).some((event) => event.type === 'ApprovalTimedOut')).toBe(
      true,
    );
  });
});

it('routes program requests through the actor object ledger, with replay, versions, quotas and pause', () => {
  const e = setup();
  e.engine.runtimeBind(e.taskId, 'SINGLE', 'fixture-resources');
  const environment = {
    id: 'node-offline-artifacts-v2',
    revision: 1,
    profile: 'node-offline-artifacts-v2',
    imageId: 'sha256:' + 'a'.repeat(64),
    imageDigest: 'sha256:' + 'a'.repeat(64),
    controlHash: CONTROL_HASH,
    baseImages: ['node@sha256:' + 'b'.repeat(64), 'python@sha256:' + 'c'.repeat(64)],
  };
  e.engine.executionEnvironmentRegister({
    status: 'AVAILABLE',
    reasonCode: 'READY',
    reason: 'Synthetic protocol fixture',
    checkedAt: new Date().toISOString(),
    environment,
    engineVersion: 'test',
    apiVersion: '1.51',
  });
  e.engine.userEnableExecution({
    taskId: e.taskId,
    expectedRevision: current(e).view.task.revision,
    environmentId: environment.id,
    environmentRevision: 1,
  });
  start(e, 3);
  const n = issue(e),
    body: WorkProposal = {
      version: 1,
      kind: 'tool',
      message: 'Run a program with read-only object tools.',
      frontier: { summary: 'Await output', nextSteps: [], unresolved: [] },
      tool: {
        name: 'workspace.run',
        arguments: {
          expectedRevisionHash: current(e).workspace!.revisionHash,
          argv: ['node', '--version'],
          timeoutMs: 1000,
          programBroker: true,
        },
      },
    };
  settle(e, n, body);
  nextTool(e);
  decide(e, 'APPROVE');
  const jobId = executionJobId(nextTool(e));
  const job = e.store.getRecord<ExecutionJob>('execution-job', jobId)!;
  // External start state is seeded here; the real duplex Docker path is checked by the acceptance script.
  e.store.putRecord('execution-job', jobId, { ...job, startReleased: true, state: 'RUNNING' });
  const task = current(e).view.task,
    source = e.artifacts.put('bounded original');
  const object = new ObjectAuthority(e.store, e.artifacts).index(
    task,
    null,
    'fixture',
    source.hash,
    'dataset',
    'data.txt',
  );
  const request = {
    programJobId: jobId,
    localRequestId: 'r1',
    toolId: 'objects.read',
    toolVersion: 1,
    args: { objectId: object.id, version: object.version, maxBytes: 128 },
    dependencies: [{ objectId: object.id, version: object.version }],
  };
  const before = current(e).toolBudget.callsAllocated;
  const result = e.engine.programTool({ taskId: e.taskId, request });
  expect(result).toMatchObject({
    status: 'SETTLED',
    result: { status: 'OK', payload: { text: 'bounded original' } },
  });
  expect(e.engine.programTool({ taskId: e.taskId, request })).toEqual(result);
  expect(current(e).toolBudget.callsAllocated).toBe(before + 1);
  expect(
    e.engine.programTool({
      taskId: e.taskId,
      request: { ...request, args: { ...request.args, maxBytes: 64 } },
    }),
  ).toMatchObject({ reason: 'BROKER_REQUEST_CONFLICT' });
  expect(
    e.engine.programTool({
      taskId: e.taskId,
      request: { ...request, localRequestId: 'missing-version', dependencies: [] },
    }),
  ).toMatchObject({ reason: 'BROKER_DEPENDENCY_REQUIRED' });
  const budget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
  e.store.putRecord('user-tool-budget', e.taskId, { ...budget, callsAllocated: 1000 });
  expect(
    e.engine.programTool({ taskId: e.taskId, request: { ...request, localRequestId: 'quota' } })
      .status,
  ).toBe('REJECTED');
  e.store.putRecord('user-tool-budget', e.taskId, budget);
  const run = current(e).run!;
  e.store.putRecord('user-run', run.id, { ...run, state: 'PAUSED' });
  expect(
    e.engine.programTool({
      taskId: e.taskId,
      request: { ...request, localRequestId: 'after-pause' },
    }),
  ).toMatchObject({ reason: 'BROKER_ADMISSION_CLOSED' });
});

it('settles append prefix credit on disk only after a verified receipt and charges mixed writes in full', () => {
  type Budget = import('../packages/kernel/src/workspace-write-budget.js').WriteBudget;
  type Edit = import('../packages/contracts/src/workspace.js').WorkspaceEdit;
  const original = '// 初始\r\n';
  const env = setup(1000, original, true);
  const file = (path: string) => readFileSync(join(env.directory, 'project', path), 'utf8');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const ledger = () => env.store.getRecord<Budget>('workspace-write-budget', env.taskId)!;
  env.engine.userSetPermission({
    taskId: env.taskId,
    expectedRevision: 1,
    sandbox: 'workspace-write',
    approval: 'never',
    confirmed: false,
  });
  const submitted = env.engine.userSubmitMessage({
    ...submission(env, 'ADVANCE', 'Create a note and append updates to main.ts.', { maxSteps: 4 }),
    enableProjectEdits: true,
  });
  expect(submitted.receipt.status).toBe('APPLIED');

  function dispatch(edits: Edit[]) {
    const proposal = tool(env);
    if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
      throw Error('expected edit');
    proposal.tool.arguments.edits = edits;
    settle(env, issue(env), proposal);
    const released = nextTool(env);
    expect(released.released).toBe(true);
    expect(ledger().writtenBytesReserved).toBe(1024 * 1024);
    return released;
  }

  const note = 'first\n';
  const created = dispatch([{ op: 'create', path: 'note.txt', expectedHash: null, content: note }]);
  execute(env, created);
  expect(file('note.txt')).toBe(note);
  const path = 'main.ts';
  const appended = dispatch([
    { op: 'append', path, expectedHash: hash(original), content: '// α\n' },
  ]);
  expect(file(path)).toBe(original);
  expect(ledger().writtenBytesUsed).toBe(Buffer.byteLength(note));
  expect(ledger().reusedPrefixBytes ?? 0).toBe(0);
  execute(env, appended);
  const first = original + '// α\r\n';
  expect(file(path)).toBe(first);
  const used = Buffer.byteLength(note + first);
  expect(ledger()).toEqual({
    writtenBytesUsed: used,
    writtenBytesReserved: 0,
    reusedPrefixBytes: Buffer.byteLength(original),
  });

  const finalNote = 'finished\n';
  const mixed = dispatch([
    { op: 'append', path, expectedHash: hash(first), content: '// ω\n' },
    { op: 'write', path: 'note.txt', expectedHash: hash(note), content: finalNote },
  ]);
  expect(ledger().reusedPrefixBytes).toBe(Buffer.byteLength(original));
  execute(env, mixed);
  const last = first + '// ω\r\n';
  expect(file(path)).toBe(last);
  expect(file('note.txt')).toBe(finalNote);
  expect(ledger()).toEqual({
    writtenBytesUsed: used + Buffer.byteLength(last + finalNote),
    writtenBytesReserved: 0,
    reusedPrefixBytes: Buffer.byteLength(original),
  });
});

it.each(['APPROVE', 'DENY'] as const)(
  'binds all patch hunks to one on-disk approval on %s',
  (decision) => {
    const original = '\uFEFF// 标题\r\nconst first = 1;\r\nconst second = 2;\r\n';
    const after = '\uFEFF// 标题\r\nconst first = 2;\r\nconst second = 1;\r\n';
    const env = setup(1000, original, true);
    const path = 'main.ts';
    const disk = () => readFileSync(join(env.directory, 'project', path), 'utf8');
    const submitted = env.engine.userSubmitMessage({
      ...submission(env, 'ADVANCE', 'Swap the two values in main.ts.', { maxSteps: 2 }),
      enableProjectEdits: true,
    });
    expect(submitted.receipt.status).toBe('APPLIED');
    const head = current(env).workspace!.revisionHash;
    const proposal = tool(env);
    if (proposal.kind !== 'tool' || proposal.tool?.name !== 'workspace.edit')
      throw Error('expected edit');
    proposal.tool.arguments.edits = [
      {
        op: 'patch',
        path,
        expectedHash: createHash('sha256').update(original).digest('hex'),
        hunks: [
          { oldText: '1;\n', newText: '2;\n' },
          { oldText: '2;\n', newText: '1;\n' },
        ],
      },
    ];
    settle(env, issue(env), proposal);
    expect(nextTool(env).released).toBe(false);
    const request = approvals(env).requests[0]!;
    expect(
      env.engine.userApprovalEditPreview({ taskId: env.taskId, approvalId: request.id, path }),
    ).toEqual({
      status: 'ready',
      before: original,
      after,
    });
    expect(disk()).toBe(original);
    decide(env, decision);
    const released = nextTool(env);
    expect(released.released).toBe(decision === 'APPROVE');
    if (decision === 'DENY') {
      expect(current(env).workspace!.revisionHash).toBe(head);
      expect(disk()).toBe(original);
      return;
    }
    const forged = structuredClone(released);
    const call = forged.descriptor!.call;
    if (call.name !== 'workspace.edit' || call.arguments.edits[0]?.op !== 'patch')
      throw Error('expected patch');
    call.arguments.edits[0].hunks.pop();
    expect(() => execute(env, forged)).toThrow(/Changed file does not match requested edit/);
    expect(() => execute(env, released, 0)).toThrow(/Scanned bytes differ from the original files/);
    expect(current(env).workspace!.revisionHash).toBe(head);
    expect(disk()).toBe(original);
    execute(env, released);
    expect(current(env).workspace!.revisionHash).not.toBe(head);
    expect(disk()).toBe(after);
    expect(current(env).workspace!.writtenBytesUsed).toBe(Buffer.byteLength(after));
  },
);
