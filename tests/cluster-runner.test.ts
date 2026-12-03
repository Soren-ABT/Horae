import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type { UserClusterView, ClusterAction } from '../packages/contracts/src/cluster.js';
import type { UserTaskView, UserSubmissionResult } from '../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../packages/contracts/src/connections.js';
import type { ProjectSnapshotSummary } from '../packages/contracts/src/project.js';
import type { UserApprovalView } from '../packages/contracts/src/approval.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';
import { canonicalJson } from '../packages/contracts/src/index.js';

const envs: Array<{ directory: string; client: KernelClient; service: DesktopService }> = [],
  releases: Array<() => void> = [],
  projectRoots: string[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const e of envs.splice(0)) {
    await e.service.stopActive().catch(() => {});
    await e.service.drain();
    await e.client.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-cluster-sdk-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  for (const directory of projectRoots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-cluster-sdk-project-')
    )
      throw new Error('UNSAFE_PROJECT_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  releases.push(release);
  return { promise, release };
}
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([
        iv,
        ...(() => {
          const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
          return [cipher.getAuthTag(), data];
        })(),
      ]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function price(provider: 'openai' | 'anthropic', model: string, fee: number) {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'fee-' + model,
    revision: 1,
    provider,
    model,
    usageProfile: provider === 'openai' ? 'openai-responses-text-v1' : 'anthropic-messages-text-v1',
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
    fixedRequestMicroUsd: fee,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Explicit offline SDK fixture, never provider pricing',
    },
  };
}
function proposal(kind: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function response(provider: 'openai' | 'anthropic', model: string, value: unknown, usage = true) {
  const text = JSON.stringify(value),
    frames =
      provider === 'openai'
        ? [
            { type: 'response.output_text.delta', delta: text },
            {
              type: 'response.completed',
              response: {
                id: randomUUID(),
                status: 'completed',
                model,
                service_tier: 'default',
                output: [],
                ...(usage
                  ? {
                      usage: {
                        input_tokens: 4,
                        output_tokens: 2,
                        total_tokens: 6,
                        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                        output_tokens_details: { reasoning_tokens: 0 },
                      },
                    }
                  : {}),
              },
            },
          ]
        : [
            {
              type: 'message_start',
              message: {
                id: randomUUID(),
                model,
                role: 'assistant',
                type: 'message',
                content: [],
                ...(usage
                  ? {
                      usage: {
                        input_tokens: 4,
                        output_tokens: 1,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 0,
                        service_tier: 'standard',
                        speed: 'standard',
                        inference_geo: null,
                      },
                    }
                  : {}),
              },
            },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              ...(usage ? { usage: { output_tokens: 2 } } : {}),
            },
            { type: 'message_stop' },
          ];
  return new Response(
    frames
      .map(
        (frame) =>
          (provider === 'anthropic' ? `event: ${frame.type}\n` : '') +
          `data: ${JSON.stringify(frame)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
type Packet = Record<string, any>;
function packet(prompt: string): Packet {
  const marker = prompt.includes('\nBEGIN_CLUSTER_PACKET\n') ? 'CLUSTER' : 'TASK';
  return JSON.parse(
    prompt.split(`\nBEGIN_${marker}_PACKET\n`)[1]!.split(`\nEND_${marker}_PACKET`)[0]!,
  );
}
type FetchHandler = (
  body: { model: string; input?: string; messages?: Array<{ content: string }> },
  p: Packet,
  init?: RequestInit,
) => Promise<Response>;
async function setup(
  handler: FetchHandler,
  strategy: 'ULTRA' | 'DELEGATED' = 'ULTRA',
  limits = { openai: 2, anthropic: 2, google: 2 },
  workspace = false,
  credentialBarrier?: (connectionName: string) => Promise<void>,
) {
  const httpErrors: string[] = [];
  const encryption = protector(),
    guardedProtector: SecretProtector = {
      protectSecret: (bytes) => encryption.protectSecret(bytes),
      async unprotectSecret(bytes) {
        const plain = await encryption.unprotectSecret(bytes);
        if (credentialBarrier) await credentialBarrier(Buffer.from(plain).toString('utf8'));
        return plain;
      },
    };
  const directory = mkdtempSync(join(tmpdir(), 'horae-cluster-sdk-')),
    client = await KernelClient.open(directory),
    service = new DesktopService(client, directory, () => {}, guardedProtector, true, {
      modelFetch: async (url, init) => {
        try {
          const body = JSON.parse(String(init?.body));
          expect(String(url)).toMatch(/^https:\/\/api\.(openai|anthropic)\.com\//);
          return await handler(body, packet(body.input ?? body.messages[0].content), init);
        } catch (error) {
          httpErrors.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
      modelRequestTimeoutMs: 10000,
    });
  envs.push({ directory, client, service });
  const models: [string, 'openai' | 'anthropic', string][] = [
      ['primary', 'openai', 'cluster-primary'],
      ['fast', 'openai', 'cluster-worker-a'],
      ['critic', 'anthropic', 'cluster-worker-b'],
    ],
    connections: ConnectionSummary[] = [];
  for (const [id, provider, model] of models)
    connections.push(
      (await service.handle('desktop.saveConnection', {
        id,
        label: id,
        provider,
        model,
        apiKey: 'OFFLINE-FAKE-' + id,
      })) as ConnectionSummary,
    );
  let snapshot: ProjectSnapshotSummary | undefined;
  if (workspace) {
    const root = mkdtempSync(join(tmpdir(), 'horae-cluster-sdk-project-'));
    projectRoots.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'base.ts'), 'export const base = 1;\n');
    const file = await client.putArtifact('export const base = 1;\n'),
      createdAt = new Date().toISOString(),
      manifest = await client.putArtifact(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt,
          consistency: 'per-file-capture',
          entries: [{ path: 'src/base.ts', artifactHash: file.hash, size: file.size }],
          totalBytes: file.size,
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      );
    snapshot = {
      id: 'offline-project',
      label: 'Immutable offline integration fixture',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    };
    const input = { summary: snapshot, sourceRoot: root };
    await client.request('control.projectRegister', {
      id: randomUUID(),
      hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
      input,
    });
  }
  let created = (await seedHistoricalTask(client, {
    connectionId: connections[0]!.id,
    connectionRevision: connections[0]!.revision,
    mode: 'general',
    goal: 'Resolve the fixed claim by bounded independent work and final integration.',
    hardConstraints: [
      {
        id: 'preserve',
        text: 'Preserve assumption C; all worker candidates require independent final acceptance.',
      },
    ],
    acceptanceCriteria: [
      { id: 'complete', text: 'Deliver a fully integrated result for the original claim.' },
    ],
    budgetMicroUsd: 1000,
    maxOutputTokens: 1000,
    priceProfile: price('openai', 'cluster-primary', 10),
    ...(snapshot ? { projectSnapshotId: snapshot.id } : {}),
  })) as TaskView;
  if (workspace)
    created = (await service.handle('desktop.enableUserWorkspace', {
      taskId: created.task.id,
      expectedRevision: created.task.revision,
    })) as TaskView;
  const configured = (await service.handle('desktop.configureUserCluster', {
    taskId: created.task.id,
    expectedRevision: created.task.revision,
    strategy,
    roles: connections.slice(1).map((c, index) => ({
      id: index === 0 ? 'fast' : 'critic',
      label: c.label,
      model: {
        connectionId: c.id,
        connectionRevision: c.revision,
        priceProfile: price(c.provider, c.model, index === 0 ? 20 : 30),
        maxOutputTokens: 1000,
      },
      allowedTools: workspace && index === 0 ? ['workspace.read', 'workspace.edit'] : [],
      writePaths: workspace && index === 0 ? ['src'] : [],
      canSpawn: false,
    })),
    maxActive: 4,
    maxDepth: 1,
    maxTurnsPerScope: 4,
    providerConcurrency: limits,
    reason: 'Explicit offline integration authorization',
  })) as TaskView;
  return { directory, client, service, taskId: created.task.id, configured, httpErrors };
}
type Env = Awaited<ReturnType<typeof setup>>;
const cluster = (e: Env) =>
  e.service.handle('desktop.userCluster', { taskId: e.taskId }) as Promise<UserClusterView>;
const state = (e: Env) =>
  e.service.handle('desktop.userTask', { taskId: e.taskId }) as Promise<UserTaskView>;
async function start(e: Env, maxSteps = 20) {
  const u = await state(e);
  return e.service.handle('desktop.startUserTask', {
    taskId: e.taskId,
    expectedRevision: u.view.task.revision,
    maxSteps,
  });
}
function spawn(scopeId: string, roleId: string): ClusterAction {
  return {
    kind: 'spawn',
    scopeId,
    roleId,
    packet: {
      goal: 'Produce a checkable bounded contribution.',
      criterionIds: ['complete'],
      acceptance: ['State assumptions and result explicitly.'],
      facts: [],
      obligations: [],
      artifactHashes: [],
    },
    dependencies: [],
  };
}
async function action(e: Env, a: ClusterAction) {
  const q = await cluster(e),
    v = await e.client.view(e.taskId);
  return e.service.handle('desktop.userClusterAction', {
    id: randomUUID(),
    taskId: e.taskId,
    planId: q.plan!.id,
    ownerEpoch: v.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: q.plan!.revision,
    action: a,
  });
}
async function until(check: () => Promise<boolean>, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('EXPECTED_CLUSTER_STATE_NOT_REACHED');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('real cluster supervisor and native SDKs over offline injected HTTP', () => {
  it.each(['DELEGATED', 'ULTRA'] as const)(
    'runs an explicitly authorized local reasoning pipeline under %s while the root waits and its own provider is full',
    async (strategy) => {
      const held = gate(),
        started = gate();
      const localCalls: string[] = [];
      let ordinaryRootCalls = 0;
      const localReport = {
        result: 'RESOLVED_IN_SCOPE',
        claims: [{ id: 'c', text: 'Conditional intermediate result under C.' }],
        assumptions: ['C remains required.'],
        unresolved: [],
      };
      const e = await setup(
        async (body, p) => {
          if (p.scopeId) {
            started.release();
            await held.promise;
            return response(
              'openai',
              body.model,
              proposal('candidate', 'Worker contribution under C.'),
            );
          }
          if (p.reasoning?.execution) {
            const phase = p.reasoning.execution;
            localCalls.push(phase.phase);
            if (phase.phase === 'SOLVE')
              return response(
                'anthropic',
                body.model,
                proposal('candidate', 'Local intermediate result.', {
                  reasoningReport: localReport,
                }),
              );
            if (phase.phase === 'CRITIQUE')
              return response(
                'anthropic',
                body.model,
                proposal('review', 'The same conditional scope must be preserved.', {
                  review: {
                    candidateTurnId: phase.candidate.turnId,
                    candidateArtifactHash: phase.candidate.artifactHash,
                    findings: [
                      { id: 'scope', kind: 'REFINE', message: 'Retain assumption C explicitly.' },
                    ],
                  },
                }),
              );
            return response(
              'anthropic',
              body.model,
              proposal('candidate', 'Keep the intermediate result conditional on C.', {
                reasoningReport: localReport,
                reviewResponse: {
                  reviewArtifactHash: phase.review.artifactHash,
                  responses: [
                    { id: 'scope', disposition: 'ACCEPT', reason: 'C remains in the report.' },
                  ],
                },
              }),
            );
          }
          ordinaryRootCalls++;
          return response(
            'openai',
            body.model,
            proposal('needs_input', 'Root remains a separate integration task.'),
          );
        },
        strategy,
        { openai: 1, anthropic: 1, google: 1 },
      );
      await action(e, spawn('waiting-worker', 'fast'));
      await action(e, {
        kind: 'wait',
        scopeIds: ['waiting-worker'],
        mode: 'all',
        afterSequence: 0,
      });
      await start(e, 10);
      await started.promise;
      const before = await state(e),
        originalCluster = await cluster(e);
      expect(originalCluster.activeCalls).toBe(1);
      const model = {
        connectionId: 'critic',
        connectionRevision: 1,
        priceProfile: price('anthropic', 'cluster-worker-b', 30),
        maxOutputTokens: 1000,
      };
      try {
        await e.service.handle('desktop.startUserReasoning', {
          taskId: e.taskId,
          workUnitId: 'local-under-cluster',
          expectedRevision: before.view.task.revision,
          expectedRunId: before.run!.id,
          expectedOwnerEpoch: before.view.task.ownerEpoch,
          question:
            'Derive an intermediate result without consuming the worker or root continuation.',
          target: { kind: 'ROOT' },
          maxCalls: 3,
          budgetMicroUsd: 90,
          execution: {
            kind: 'SEQUENTIAL_REVIEW',
            solver: model,
            critic: model,
            synthesis: { reuse: 'SOLVER' },
            rounds: 1,
            reason:
              'Explicit per-role recipients; same model is intentionally used for this scheduling fixture.',
          },
        });
        await until(
          async () =>
            (
              (await e.service.handle('desktop.getUserReasoning', {
                taskId: e.taskId,
                workUnitId: 'local-under-cluster',
              })) as UserReasoningView
            ).unit.waitReason === 'CHECK',
        );
        const local = (await e.service.handle('desktop.getUserReasoning', {
          taskId: e.taskId,
          workUnitId: 'local-under-cluster',
        })) as UserReasoningView;
        const after = await state(e),
          q = await cluster(e);
        expect(localCalls).toEqual(['SOLVE', 'CRITIQUE', 'SYNTHESIZE']);
        expect(ordinaryRootCalls).toBe(0);
        expect(local.unit.sourceRunId).toBe(before.run!.id);
        expect(local.unit.checks).toEqual([]);
        expect(local.usage).toMatchObject({ spent: 90, reserved: 0, unknown: 0 });
        expect(after.view.budget).toMatchObject({ spent: 90, reserved: 20, unknown: 0 });
        expect(after.state.frontier).toEqual(before.state.frontier);
        expect(after.state.candidate).toEqual(before.state.candidate);
        expect(q.plan!.id).toBe(originalCluster.plan!.id);
        expect(q.plan!.rootWaiting).toEqual(originalCluster.plan!.rootWaiting);
        expect(q.plan!.rootInboxCursor).toBe(originalCluster.plan!.rootInboxCursor);
        expect(q.activeCalls).toBe(1);
        expect(e.httpErrors).toEqual([]);
      } finally {
        held.release();
        await e.service.drain();
      }
      expect((await state(e)).view.task.status).not.toBe('ACCEPTED');
    },
  );

  it('applies QUEUE while the main line waits and both workers are admitted before credentials, without dropping or releasing an execution', async () => {
    const held = gate(),
      ready = gate();
    let credentialWaits = 0,
      workerHttpCalls = 0,
      rootCalls = 0;
    const e = await setup(
      async (body, p) => {
        if (p.scopeId) {
          workerHttpCalls++;
          return response(
            body.model === 'cluster-worker-b' ? 'anthropic' : 'openai',
            body.model,
            proposal('candidate', 'This superseded worker must never be sent.'),
          );
        }
        rootCalls++;
        if (p.inputVersion > 1)
          return response(
            'openai',
            body.model,
            proposal(
              'candidate',
              'Processed the queued requirement under the original root and constraints.',
            ),
          );
        const a =
          rootCalls === 1
            ? spawn('worker-a', 'fast')
            : rootCalls === 2
              ? spawn('worker-b', 'critic')
              : {
                  kind: 'wait',
                  scopeIds: ['worker-a', 'worker-b'],
                  mode: 'all',
                  afterSequence: p.cluster.mailbox.throughSequence,
                };
        return response(
          'openai',
          body.model,
          proposal('cluster', 'Continue only the existing explicit root authorization.', {
            cluster: a,
          }),
        );
      },
      'ULTRA',
      { openai: 2, anthropic: 2, google: 2 },
      false,
      async (name) => {
        if (name === 'OFFLINE-FAKE-fast' || name === 'OFFLINE-FAKE-critic') {
          credentialWaits++;
          if (credentialWaits === 2) ready.release();
          await held.promise;
        }
      },
    );
    await start(e);
    await ready.promise;
    await until(async () => Boolean((await cluster(e)).plan!.rootWaiting));
    const before = await state(e),
      oldPlan = (await cluster(e)).plan!.id;
    expect(rootCalls).toBe(3);
    expect(workerHttpCalls).toBe(0);
    expect((await e.client.view(e.taskId)).budget).toMatchObject({
      spent: 30,
      reserved: 50,
      unknown: 0,
    });
    const saved = (await e.service.handle('desktop.submitUserMessage', {
      submissionId: 'queued-during-credential-wait',
      taskId: e.taskId,
      message: 'Also include the queued requirement while preserving all root obligations.',
      intent: 'QUEUE',
      expectedInputVersion: before.view.task.inputVersion,
      expectedContractVersion: before.view.task.contractVersion,
      expectedAuthorizationVersion: before.view.task.authorizationVersion,
      expectedOwnerEpoch: before.view.task.ownerEpoch,
      expectedRunId: before.run!.id,
      runPolicy: { maxSteps: 1 },
    })) as UserSubmissionResult;
    expect(['QUEUED', 'APPLIED']).toContain(saved.receipt.status);
    // Delivery ends the queued turn; there is no candidate waiting for review.
    await until(async () => {
      const current = await state(e);
      return (
        current.view.task.inputVersion === 2 &&
        current.run?.state === 'STOPPED' &&
        current.run.reason === 'DELIVERED'
      );
    });
    const after = await state(e),
      view = await e.client.view(e.taskId);
    expect(after.state.candidate).toBeNull();
    expect(after.view.task.inputVersion).toBe(2);
    expect(after.run!.id).not.toBe(before.run!.id);
    expect(after.run!.stepsAllocated).toBe(1);
    expect((await cluster(e)).plan!.id).not.toBe(oldPlan);
    expect(workerHttpCalls).toBe(0);
    expect(
      view.operations.filter((op) => op.status === 'CANCELLED' && op.actualCost === 0),
    ).toHaveLength(2);
    expect(view.budget).toMatchObject({ spent: 40, reserved: 0, unknown: 0, available: 960 });
    held.release();
    await e.service.drain();
    expect(workerHttpCalls).toBe(0);
    expect((await e.client.view(e.taskId)).budget).toMatchObject({
      spent: 40,
      reserved: 0,
      unknown: 0,
    });
  }, 20000);
  it('holds a real worker write at ASK, then resumes the same frozen tool and root run after exact user approval', async () => {
    let workers = 0,
      roots = 0,
      read = false;
    const e = await setup(
      async (body, p) => {
        if (p.scopeId) {
          workers++;
          return response(
            'openai',
            body.model,
            workers === 1
              ? proposal('tool', 'Create one isolated source file.', {
                  tool: {
                    name: 'workspace.edit',
                    arguments: {
                      expectedRevisionHash: p.workspaceRevisionHash,
                      edits: [
                        {
                          op: 'create',
                          path: 'src/approved.ts',
                          expectedHash: null,
                          content: 'export const approved = true;\n',
                        },
                      ],
                    },
                  },
                })
              : proposal('candidate', 'The approved isolated change is ready for integration.'),
          );
        }
        roots++;
        let a: ClusterAction | undefined;
        const s = p.cluster.scopes.find((v: Packet) => v.id === 'writer');
        if (roots === 1) a = spawn('writer', 'fast');
        else if (!s?.candidateArtifactHash)
          a = {
            kind: 'wait',
            scopeIds: ['writer'],
            mode: 'all',
            afterSequence: p.cluster.mailbox.throughSequence,
          };
        else if (!read) {
          read = true;
          a = { kind: 'status', scopeIds: ['writer'], offsetBytes: 0, maxBytes: 8192 };
        } else if (!s.resolution)
          a = {
            kind: 'merge',
            scopeId: 'writer',
            candidateArtifactHash: s.candidateArtifactHash,
            disposition: 'INCLUDE',
            reason: 'Read and integrated the approved current source.',
          };
        return response(
          'openai',
          body.model,
          a
            ? proposal('cluster', 'Continue without expanding authorization.', { cluster: a })
            : proposal(
                'candidate',
                'Integrated approved change; independent workspace and task acceptance remain.',
              ),
        );
      },
      'ULTRA',
      { openai: 2, anthropic: 2, google: 2 },
      true,
    );
    const before = await state(e);
    await e.service.handle('desktop.configureUserApproval', {
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      expectedPolicyRevision: 0,
      mode: 'ASK',
    });
    await start(e);
    const approvals = () =>
      e.service.handle('desktop.getUserApprovals', {
        taskId: e.taskId,
      }) as Promise<UserApprovalView>;
    await until(async () => (await approvals()).pendingCount === 1);
    await until(async () => Boolean((await cluster(e)).plan!.rootWaiting));
    const pending = (await approvals()).requests[0]!,
      held = await cluster(e),
      u = await state(e),
      originalRootHead = u.workspace!.revisionHash,
      sourceOperationId = pending.descriptor.sourceOperationId;
    expect(held.scopes[0]!).toMatchObject({
      state: 'WAITING',
      reason: 'APPROVAL_REQUIRED',
      workspaceRevisionHash: originalRootHead,
    });
    expect(workers).toBe(1);
    const runId = u.run!.id;
    await new Promise((r) => setTimeout(r, 120));
    expect(workers).toBe(1);
    await e.service.handle('desktop.decideUserApproval', {
      taskId: e.taskId,
      approvalId: pending.id,
      expectedPolicyRevision: 1,
      decision: 'APPROVE',
      reason: 'Reviewed this exact file creation within the delegated path.',
    });
    await e.service.drain();
    const final = await state(e),
      history = await approvals();
    expect(workers).toBe(2);
    expect(final.run!.id).toBe(runId);
    expect(final.workspace!.revisionHash).not.toBe(originalRootHead);
    expect(final.workspace!.review).toBeNull();
    // The resumed root turn delivered its integrated candidate directly.
    expect(final.state.candidate).toBeNull();
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(history.requests[0]!).toMatchObject({
      status: 'RELEASED',
      descriptor: { sourceOperationId },
    });
    expect((await cluster(e)).scopes[0]!.turnsAllocated).toBe(2);
    expect(final.view.budget.unknown).toBe(0);
  }, 20000);
  it('overlaps two frozen heterogeneous workers, yields root wait, merges both results and delivers the integrated result', async () => {
    const workersReady = gate(),
      release = gate();
    let running = 0,
      maxRunning = 0,
      workerCalls = 0,
      rootCalls = 0;
    const models: string[] = [];
    const e = await setup(async (body, p) => {
      models.push(body.model);
      if (p.scopeId) {
        workerCalls++;
        running++;
        maxRunning = Math.max(maxRunning, running);
        if (workerCalls === 2) workersReady.release();
        await release.promise;
        running--;
        expect(p.rootAuthority.hardConstraints[0].id).toBe('preserve');
        return response(
          body.model === 'cluster-worker-b' ? 'anthropic' : 'openai',
          body.model,
          proposal('candidate', 'Local result with assumption C preserved.'),
        );
      }
      rootCalls++;
      expect(p.rootAuthority.hardConstraints[0].id).toBe('preserve');
      let a: ClusterAction | undefined;
      if (rootCalls === 1) a = spawn('worker-a', 'fast');
      else if (rootCalls === 2) a = spawn('worker-b', 'critic');
      else if (rootCalls === 3)
        a = {
          kind: 'wait',
          scopeIds: ['worker-a', 'worker-b'],
          mode: 'all',
          afterSequence: p.cluster.mailbox.throughSequence,
        };
      else if (rootCalls === 4 || rootCalls === 5)
        a = {
          kind: 'status',
          scopeIds: [rootCalls === 4 ? 'worker-a' : 'worker-b'],
          offsetBytes: 0,
          maxBytes: 8192,
        };
      else if (rootCalls === 6 || rootCalls === 7) {
        const id = rootCalls === 6 ? 'worker-a' : 'worker-b',
          scope = p.cluster.scopes.find((s: Packet) => s.id === id);
        a = {
          kind: 'merge',
          scopeId: id,
          candidateArtifactHash: scope.candidateArtifactHash,
          disposition: 'INCLUDE',
          reason: 'Read the directed source and integrated its compatible assumptions.',
        };
      }
      return response(
        'openai',
        body.model,
        a
          ? proposal('cluster', 'Continue controlled collaboration.', { cluster: a })
          : proposal(
              'candidate',
              'Integrated proof preserving C and both contributions, pending independent acceptance.',
            ),
      );
    });
    await start(e);
    await until(async () => workerCalls === 2, 5000).catch(async () => {
      throw new Error(
        JSON.stringify({
          rootCalls,
          workerCalls,
          httpErrors: e.httpErrors,
          task: (await state(e)).view.task,
          run: (await state(e)).run,
          cluster: await cluster(e),
        }),
      );
    });
    await until(async () => Boolean((await cluster(e)).plan!.rootWaiting));
    expect(maxRunning).toBe(2);
    expect(rootCalls).toBe(3);
    expect((await e.client.view(e.taskId)).budget).toMatchObject({
      spent: 30,
      reserved: 50,
      unknown: 0,
    });
    const rootRun = (await state(e)).run!.id;
    await new Promise((r) => setTimeout(r, 120));
    expect(rootCalls).toBe(3);
    release.release();
    await e.service.drain();
    const result = await state(e),
      q = await cluster(e);
    expect(result.run!.id).toBe(rootRun);
    expect(rootCalls).toBe(8);
    expect(workerCalls).toBe(2);
    expect(new Set(models)).toEqual(
      new Set(['cluster-primary', 'cluster-worker-a', 'cluster-worker-b']),
    );
    expect(
      q.scopes.every((s) => s.state === 'CANDIDATE' && s.resolution?.disposition === 'INCLUDE'),
    ).toBe(true);
    expect(q.budget).toMatchObject({ spent: 130, reserved: 0, unknown: 0, available: 870 });
    // The integrated candidate is the delivery: the task stays READY, the run
    // stops with DELIVERED, and no human review receipt is manufactured.
    expect(result.view.task.status).toBe('READY');
    expect(result.state.candidate).toBeNull();
    expect(result.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(result.view.task.stopReason).toBeNull();
    expect(result.view.budget.spent).toBe(130);
  }, 20000);
  it('cancels the whole live tree while retaining unknown native usage and never dispatches replacement workers', async () => {
    const ready = gate(),
      release = gate();
    let workers = 0,
      root = 0;
    const e = await setup(async (body, p) => {
      if (p.scopeId) {
        workers++;
        if (workers === 2) ready.release();
        await release.promise;
        return response(
          body.model === 'cluster-worker-b' ? 'anthropic' : 'openai',
          body.model,
          proposal('candidate', 'Late work is archived.'),
          false,
        );
      }
      root++;
      const a =
        root === 1
          ? spawn('worker-a', 'fast')
          : root === 2
            ? spawn('worker-b', 'critic')
            : { kind: 'wait', scopeIds: ['worker-a', 'worker-b'], mode: 'all', afterSequence: 0 };
      return response(
        'openai',
        body.model,
        proposal('cluster', 'Waiting for live workers.', { cluster: a }),
      );
    });
    await start(e);
    await ready.promise;
    const u = await state(e);
    await e.service.handle('desktop.stopUserTask', {
      taskId: e.taskId,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    release.release();
    await e.service.drain();
    const q = await cluster(e),
      view = await e.client.view(e.taskId);
    expect(view.task.status).toBe('CANCELLED');
    expect(q.scopes.every((s) => s.state === 'CANCELLED' && s.candidate === null)).toBe(true);
    expect(view.budget.unknown).toBe(50);
    expect(view.budget.reserved).toBe(0);
    expect(workers).toBe(2);
  }, 20000);
  it('enforces provider backpressure across real HTTP requests without blocking another provider', async () => {
    const one = gate(),
      anthropic = gate(),
      release = gate();
    let openaiRunning = 0,
      maxOpenai = 0,
      openaiStarted = 0,
      otherStarted = 0;
    const e = await setup(
      async (body, p) => {
        if (p.scopeId) {
          if (body.model === 'cluster-worker-b') {
            otherStarted++;
            anthropic.release();
            await release.promise;
            return response(
              'anthropic',
              body.model,
              proposal('candidate', 'Other-provider result.'),
            );
          }
          openaiStarted++;
          openaiRunning++;
          maxOpenai = Math.max(maxOpenai, openaiRunning);
          one.release();
          await release.promise;
          openaiRunning--;
          return response('openai', body.model, proposal('candidate', 'Bounded completed worker.'));
        }
        return response(
          'openai',
          body.model,
          proposal('cluster', 'Main line yields while explicit workers run.', {
            cluster: {
              kind: 'wait',
              scopeIds: ['worker-a', 'worker-b', 'worker-c'],
              mode: 'all',
              afterSequence: 0,
            },
          }),
        );
      },
      'DELEGATED',
      { openai: 1, anthropic: 1, google: 1 },
    );
    await action(e, spawn('worker-a', 'fast'));
    await action(e, spawn('worker-b', 'fast'));
    await action(e, spawn('worker-c', 'critic'));
    expect(openaiStarted + otherStarted).toBe(0);
    await start(e, 10);
    await Promise.all([one.promise, anthropic.promise]);
    await new Promise((r) => setTimeout(r, 100));
    expect(maxOpenai).toBe(1);
    expect(openaiStarted).toBe(1);
    expect(otherStarted).toBe(1);
    const u = await state(e);
    await e.service.handle('desktop.stopUserTask', {
      taskId: e.taskId,
      expectedRunId: u.run!.id,
      expectedOwnerEpoch: u.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    release.release();
    await e.service.drain();
    expect(maxOpenai).toBe(1);
  }, 20000);
  it('allows explicit DELEGATED spawn but rejects a model attempting to self-dispatch', async () => {
    let worker = 0;
    const e = await setup(async (body, p) => {
      if (p.scopeId) {
        worker++;
        return response(
          'openai',
          body.model,
          proposal('candidate', 'Explicitly dispatched result.'),
        );
      }
      return response(
        'openai',
        body.model,
        proposal('cluster', 'Attempt unauthorized autonomous dispatch.', {
          cluster: spawn('auto', 'fast'),
        }),
      );
    }, 'DELEGATED');
    await action(e, spawn('user-worker', 'fast'));
    expect((await cluster(e)).scopes).toHaveLength(1);
    expect(worker).toBe(0);
    await start(e, 1);
    await e.service.drain();
    const q = await cluster(e),
      u = await state(e);
    expect(q.scopes.some((s) => s.id === 'auto')).toBe(false);
    expect(u.view.task.stopReason).toBe('CLUSTER_EXPLICIT_DISPATCH_REQUIRED');
  }, 20000);
  it('wakes an existing root run for a worker needs-input request without spending idle model turns', async () => {
    const release = gate(),
      ready = gate();
    let root = 0,
      worker = 0;
    const e = await setup(async (body, p) => {
      if (p.scopeId) {
        worker++;
        ready.release();
        await release.promise;
        return response(
          'openai',
          body.model,
          proposal('needs_input', 'Need assumption C clarified.'),
        );
      }
      root++;
      const a =
        root === 1
          ? spawn('worker-a', 'fast')
          : root === 2
            ? { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 }
            : undefined;
      return response(
        'openai',
        body.model,
        a
          ? proposal('cluster', 'Controlled wait.', { cluster: a })
          : proposal('needs_input', 'Worker needs assumption C clarified; asking the user.'),
      );
    });
    await start(e);
    await ready.promise;
    await until(async () => Boolean((await cluster(e)).plan!.rootWaiting));
    expect(root).toBe(2);
    release.release();
    await e.service.drain();
    expect(root).toBe(3);
    expect(worker).toBe(1);
    expect((await state(e)).view.task.stopReason).toBe('NEEDS_INPUT');
    expect((await cluster(e)).unresolvedScopeIds).toEqual(['worker-a']);
  }, 20000);
});
