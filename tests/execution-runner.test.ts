import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { runUserTask, reconcileUserTask } from '../dist/packages/kernel/src/user-runner.js';
import { ArtifactStore } from '../dist/packages/storage/src/index.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import type {
  ExecutionHandle,
  ExecutionObservation,
  PreparedExecution,
  ExecutionProbe,
} from '../packages/contracts/src/execution.js';
import type { ExecutionBackend, ExecutionPhase } from '../packages/kernel/src/execution-runner.js';
import type { UserExecutionsView } from '../packages/contracts/src/user-execution.js';
import type { TaskView } from '../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../packages/contracts/src/user-task.js';
import type { ProjectSnapshotSummary } from '../packages/contracts/src/project.js';

const directories: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.drain()));
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-execution-runner-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** Protocol/state-machine fixture. This does not execute code or validate a real container. */
class BackendFixture implements ExecutionBackend {
  state: ExecutionObservation['state'] = 'MISSING';
  starts = 0;
  stops = 0;
  prepares = 0;
  cleanups = 0;
  unavailable = false;
  holdStart: (() => Promise<void>) | undefined;
  exitImmediately = true;
  stdout = 'fixture test observation: 42\n';
  constructor(readonly dataDir: string) {}
  async probe(): Promise<ExecutionProbe> {
    return {
      status: this.unavailable ? 'ENVIRONMENT_UNAVAILABLE' : 'AVAILABLE',
      reasonCode: this.unavailable ? 'ENGINE_UNREACHABLE' : 'READY',
      reason: 'Explicit offline test fixture',
      checkedAt: new Date().toISOString(),
      environment: EXECUTION_ENVIRONMENT,
      engineVersion: 'fixture',
      apiVersion: '1.51',
    };
  }
  handle(p: PreparedExecution): ExecutionHandle {
    return {
      requestHash: p.requestHash,
      containerId: 'a'.repeat(64),
      stagingContainerId: 'b'.repeat(64),
    };
  }
  async prepare(p: PreparedExecution) {
    this.prepares++;
    if (this.unavailable)
      return {
        status: 'ENVIRONMENT_UNAVAILABLE' as const,
        handle: null,
        reason: 'fixture unavailable before effects',
      };
    this.state = 'CREATED';
    return { status: 'PREPARED' as const, handle: this.handle(p), reason: '' };
  }
  async inspect(p: PreparedExecution): Promise<ExecutionObservation> {
    return {
      state: this.state,
      handle: this.state === 'MISSING' ? null : this.handle(p),
      exitCode: this.state === 'EXITED' ? 0 : null,
      oomKilled: this.state === 'EXITED' ? false : null,
      startedAt: null,
      finishedAt: null,
      observedAt: new Date().toISOString(),
      reason: 'fixture observation',
    };
  }
  async start(p: PreparedExecution) {
    this.starts++;
    this.state = 'RUNNING';
    await this.holdStart?.();
    if (this.exitImmediately) this.state = 'EXITED';
    return this.inspect(p);
  }
  async cancel(p: PreparedExecution) {
    this.stops++;
    this.state = 'EXITED';
    return this.inspect(p);
  }
  async collect(p: PreparedExecution) {
    const a = new ArtifactStore(this.dataDir),
      stdout = a.put(this.stdout),
      stderr = a.put('');
    return {
      status: 'COLLECTED' as const,
      reason: 'fixture only',
      output: {
        stdoutHash: stdout.hash,
        stderrHash: stderr.hash,
        stdoutBytes: stdout.size,
        stderrBytes: stderr.size,
        truncated: false,
        completeness: 'NOT_PROVEN' as const,
        observation: await this.inspect(p),
      },
    };
  }
  async cleanup() {
    this.cleanups++;
    this.state = 'MISSING';
    return { status: 'CLEANED' as const, reason: 'fixture resources removed' };
  }
}

function proposal(tool?: WorkProposal['tool']): WorkProposal {
  return {
    version: 1,
    kind: tool ? 'tool' : 'needs_input',
    message: tool
      ? 'Run the explicitly permitted offline check.'
      : 'Review the recorded output and remaining evidence.',
    frontier: {
      summary: 'Source and execution evidence remain separate.',
      nextSteps: [],
      unresolved: ['Independent acceptance remains required.'],
    },
    ...(tool ? { tool } : {}),
  };
}
function response(value: WorkProposal) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'test-model',
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        },
      },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function packet(body: unknown) {
  const p = JSON.parse(String(body)).input as string;
  return JSON.parse(p.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!);
}
async function setup(respond?: (packet: any, ordinal: number) => WorkProposal) {
  const root = fs.mkdtempSync(join(tmpdir(), 'horae-execution-runner-'));
  directories.push(root);
  const dataDir = join(root, 'state'),
    source = join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(join(source, 'answer.js'), 'console.log(42);\n');
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const backend = new BackendFixture(dataDir),
    packets: any[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const p = packet(init?.body);
    packets.push(p);
    return response(
      respond
        ? respond(p, packets.length)
        : packets.length === 1
          ? proposal({
              name: 'workspace.run',
              arguments: {
                expectedRevisionHash: p.workspaceAccess.revisionHash,
                argv: ['node', 'answer.js'],
                timeoutMs: 1000,
              },
            })
          : proposal(),
    );
  };
  const protector = {
    async protectSecret(v: Uint8Array) {
      return Buffer.from(v);
    },
    async unprotectSecret(v: Uint8Array) {
      return Buffer.from(v);
    },
  };
  const service = new DesktopService(client, dataDir, () => {}, protector, true, {
    modelFetch: fetch,
    executionBackend: backend,
  });
  services.push(service);
  await service.handle('desktop.saveConnection', {
    id: 'fixture-model',
    provider: 'openai',
    model: 'test-model',
    label: 'Fixture',
    apiKey: 'offline-fixture-only',
  });
  const snapshot = (await service.handle('desktop.importProjectSnapshot', {
    rootPath: source,
  })) as ProjectSnapshotSummary;
  const rate = { numerator: 1, denominator: 1 };
  let view = (await seedHistoricalTask(client, {
    mode: 'coding',
    goal: 'Run an authorized offline check and preserve its evidence for review.',
    hardConstraints: [{ id: 'no-self-accept', text: 'Execution is not independent acceptance.' }],
    connectionId: 'fixture-model',
    connectionRevision: 1,
    budgetMicroUsd: 10000,
    maxOutputTokens: 32,
    projectSnapshotId: snapshot.id,
    priceProfile: {
      id: 'fixture-prices',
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
      inputTokenCeiling: 100,
      outputTokenCeiling: 32,
      provenance: { kind: 'user-configured', reference: 'Explicit offline fixture prices' },
    },
  })) as TaskView;
  view = (await service.handle('desktop.enableUserWorkspace', {
    taskId: view.task.id,
    expectedRevision: view.task.revision,
  })) as TaskView;
  view = (await service.handle('desktop.enableUserExecution', {
    taskId: view.task.id,
    expectedRevision: view.task.revision,
    environmentId: EXECUTION_ENVIRONMENT.id,
    environmentRevision: 1,
  })) as TaskView;
  await service.drain();
  return { root, dataDir, source, client, backend, service, view, fetch, packets, protector };
}
async function task(service: DesktopService, taskId: string) {
  return (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
}
async function jobs(service: DesktopService, taskId: string) {
  return (await service.handle('desktop.userExecutions', { taskId })) as UserExecutionsView;
}
async function authorize(client: KernelClient, view: TaskView) {
  const result = await client.request<{ result: TaskView }>('control.userStart', {
    id: randomUUID(),
    hash: 'c'.repeat(64),
    input: { taskId: view.task.id, expectedRevision: view.task.revision, maxSteps: 2 },
  });
  return result.result;
}

describe('isolated execution runner / explicit offline fixtures', () => {
  it('corrects rejected run parameters and reads saved log pages without repeating execution', async () => {
    let jobId = '';
    const s = await setup((p, ordinal) => {
      const observed = p.projectToolObservations.at(-1);
      const value = observed ? JSON.parse(observed.content) : null;
      if (ordinal === 1)
        return proposal({
          name: 'workspace.run',
          arguments: {
            expectedRevisionHash: 'e'.repeat(64),
            argv: ['node', 'answer.js'],
            timeoutMs: 1000,
          },
        });
      if (ordinal === 2) {
        expect(value.status).toBe('CONFLICT');
        expect(p.executionAccess.budget.jobsAllocated).toBe(0);
        return proposal({
          name: 'workspace.run',
          arguments: {
            expectedRevisionHash: p.workspaceAccess.revisionHash,
            argv: ['node', 'answer.js'],
            cwdRelative: 'missing',
            timeoutMs: 1000,
          },
        });
      }
      if (ordinal === 3) {
        expect(value.status).toBe('INVALID_REQUEST');
        expect(p.executionAccess.budget.jobsAllocated).toBe(0);
        return proposal({
          name: 'workspace.run',
          arguments: {
            expectedRevisionHash: p.workspaceAccess.revisionHash,
            argv: ['node', 'answer.js'],
            timeoutMs: 1000,
          },
        });
      }
      if (ordinal === 4) {
        expect(value.payload.kind).toBe('execution');
        expect(value.payload.truncated).toBe(true);
        expect(value.payload.stdout).not.toContain('tail-check-marker');
        jobId = value.payload.jobId;
        return proposal({
          name: 'workspace.log',
          arguments: { jobId, stream: 'stdout', offsetBytes: 0, maxBytes: 4096 },
        });
      }
      if (ordinal === 5) {
        expect(value.payload.kind).toBe('execution_log');
        expect(value.payload.nextOffsetBytes).toBe(4096);
        expect(value.payload.sourceWorkspaceRevisionHash).toBe(p.workspaceAccess.revisionHash);
        return proposal({
          name: 'workspace.log',
          arguments: {
            jobId,
            stream: 'stdout',
            offsetBytes: value.payload.nextOffsetBytes,
            maxBytes: 4096,
          },
        });
      }
      expect(value.payload.content).toContain('tail-check-marker');
      expect(value.payload.nextOffsetBytes).toBeNull();
      expect(value.payload.completeness).toBe('NOT_PROVEN');
      return proposal();
    });
    s.backend.stdout = 'fixture output\n' + 'x'.repeat(5500) + 'tail-check-marker\n';
    await s.service.handle('desktop.startUserTask', {
      taskId: s.view.task.id,
      expectedRevision: s.view.task.revision,
      maxSteps: 6,
    });
    await s.service.drain();
    const ledger = await jobs(s.service, s.view.task.id),
      current = await task(s.service, s.view.task.id);
    expect(s.packets).toHaveLength(6);
    expect(s.backend.starts).toBe(1);
    expect(ledger.totalJobs).toBe(1);
    expect(ledger.budget).toEqual({ jobsAllocated: 1, timeMsUsed: 1000, timeMsReserved: 0 });
    expect(current.toolBudget.callsAllocated).toBe(5);
    expect(current.toolBudget.scannedBytesUsed).toBe(2 * Buffer.byteLength(s.backend.stdout));
    expect(current.view.evidence).toEqual([]);
  });
  it('connects model proposal, independent action releases, artifacts and next-turn evidence without PASS', async () => {
    const s = await setup();
    await s.service.handle('desktop.startUserTask', {
      taskId: s.view.task.id,
      expectedRevision: s.view.task.revision,
      maxSteps: 2,
    });
    await s.service.drain();
    const current = await task(s.service, s.view.task.id),
      ledger = await jobs(s.service, s.view.task.id);
    expect(s.backend.starts).toBe(1);
    expect(s.backend.cleanups).toBe(1);
    expect(ledger.jobs).toHaveLength(1);
    expect(ledger.jobs[0]).toMatchObject({ state: 'CLEANED', outcome: 'EXITED' });
    expect(ledger.budget).toEqual({ jobsAllocated: 1, timeMsUsed: 1000, timeMsReserved: 0 });
    expect(s.packets).toHaveLength(2);
    expect(s.packets[0].executionAccess.state).toBe('ACTIVE');
    expect(s.packets[1].projectToolObservations[0].content).toContain(
      'fixture test observation: 42',
    );
    expect(s.packets[1].projectToolObservations[0].currentVersion).toBe(true);
    expect(current.view.task.status).not.toBe('ACCEPTED');
    expect(current.view.evidence).toEqual([]);
    const page = await s.service.handle('desktop.executionLog', {
      taskId: s.view.task.id,
      jobId: ledger.jobs[0]!.id,
      stream: 'stdout',
    });
    expect(page).toMatchObject({
      content: 'fixture test observation: 42\n',
      completeness: 'NOT_PROVEN',
    });
    expect(fs.readFileSync(join(s.source, 'answer.js'), 'utf8')).toBe('console.log(42);\n');
  });
  it('settles a pre-effect unavailable environment without calling cleanup or leaving an uncertain job', async () => {
    const s = await setup();
    s.backend.unavailable = true;
    await s.service.handle('desktop.startUserTask', {
      taskId: s.view.task.id,
      expectedRevision: s.view.task.revision,
      maxSteps: 2,
    });
    await s.service.drain();
    const ledger = await jobs(s.service, s.view.task.id);
    expect(ledger.jobs[0]).toMatchObject({ state: 'CLEANED', outcome: 'ENVIRONMENT_UNAVAILABLE' });
    expect(s.backend.starts).toBe(0);
    expect(s.backend.cleanups).toBe(0);
    expect(s.packets[1].projectToolObservations[0].content).toContain('ENVIRONMENT_UNAVAILABLE');
  });
  it.each([false, true])(
    'keeps stopping after scope revocation even with a lost start response (%s)',
    async (lostResponse) => {
      const s = await setup();
      s.backend.exitImmediately = false;
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((r) => (entered = r)),
        blocked = new Promise<void>((r) => (release = r));
      s.backend.holdStart = async () => {
        entered();
        await blocked;
        if (lostResponse) throw new Error('START_REPLY_LOST');
      };
      await s.service.handle('desktop.startUserTask', {
        taskId: s.view.task.id,
        expectedRevision: s.view.task.revision,
        maxSteps: 2,
      });
      await started;
      const current = await task(s.service, s.view.task.id);
      try {
        await s.service.handle('desktop.revokeUserExecution', {
          taskId: s.view.task.id,
          expectedRevision: current.view.task.revision,
          expectedAuthorizationVersion: current.executionGrant!.authorizationVersion,
        });
      } finally {
        release();
      }
      await s.service.drain();
      const ledger = await jobs(s.service, s.view.task.id);
      expect(ledger.grant?.state).toBe('REVOKED');
      expect(ledger.jobs[0]).toMatchObject({ state: 'CLEANED', outcome: 'CANCELLED' });
      expect(s.backend.starts).toBe(1);
      expect(s.backend.stops).toBe(1);
      expect(s.backend.cleanups).toBe(1);
      expect(s.packets).toHaveLength(1);
    },
  );
  it.each<ExecutionPhase>([
    'after-action-release',
    'after-action-effect',
    'after-action-artifact',
    'after-action-settlement',
  ])('reopens the durable ledger at %s and never repeats START', async (phase) => {
    const s = await setup(),
      authorized = await authorize(s.client, s.view);
    const current = await task(s.service, s.view.task.id);
    await expect(
      runUserTask(s.client, s.dataDir, s.view.task.id, current.run!.id, {
        credential: async () => 'offline-fixture-only',
        fetch: s.fetch,
        executionBackend: s.backend,
        executionBarrier: async (p, _id, kind) => {
          if (p === phase && kind === 'START') throw new Error('INJECTED_DRIVER_DEATH');
        },
      }),
    ).rejects.toThrow('INJECTED_DRIVER_DEATH');
    await s.client.close();
    clients.splice(clients.indexOf(s.client), 1);
    const reopened = await KernelClient.open(s.dataDir);
    clients.push(reopened);
    await reconcileUserTask(reopened, s.dataDir, s.view.task.id, { executionBackend: s.backend });
    const ledger = await reopened.request<UserExecutionsView>('control.userExecutions', {
      taskId: s.view.task.id,
    });
    expect(s.backend.starts).toBe(phase === 'after-action-release' ? 0 : 1);
    expect(ledger.jobs[0]?.state).toBe('CLEANED');
    expect(ledger.budget).toEqual({ jobsAllocated: 1, timeMsUsed: 1000, timeMsReserved: 0 });
    expect(s.packets).toHaveLength(1);
    expect((await reopened.view(authorized.task.id)).task.status).not.toBe('ACCEPTED');
  });
});
