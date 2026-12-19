import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { hostExecEnvironment } from '../packages/contracts/src/host-exec.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { JobAuthority } from '../packages/kernel/src/background-jobs.js';
import {
  BackgroundJobRunner,
  type JobLauncher,
  type JobProcessOutcome,
} from '../packages/kernel/src/background-job-runner.js';

const opened = new Set<{ directory: string; store: Store }>();
const roots = new Set<string>();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const handle of opened) {
    try {
      handle.store.close();
    } catch {
      /* already closed by the test */
    }
    safeRemove(handle.directory, 'horae-jobs-');
  }
  opened.clear();
  for (const root of roots) safeRemove(root, 'horae-jobs-root-');
  roots.clear();
});

function safeRemove(directory: string, prefix: string): void {
  if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith(prefix))
    throw new Error('UNSAFE_TEST_CLEANUP');
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-jobs-'));
  const store = new Store(directory);
  const handle = { directory, store };
  opened.add(handle);
  return handle;
}

/** Close the kernel and reopen the same data directory, like a restart would. */
function restart(previous: { directory: string; store: Store }) {
  previous.store.close();
  opened.delete(previous);
  const handle = { directory: previous.directory, store: new Store(previous.directory) };
  opened.add(handle);
  return handle;
}

function root(): string {
  const directory = mkdtempSync(join(tmpdir(), 'horae-jobs-root-'));
  roots.add(directory);
  return directory;
}

/** A launcher whose process never ends on its own; tests decide when it dies. */
function fakeLauncher(options: { text?: string; pid?: number } = {}): JobLauncher & {
  kills: string[];
  ends: Array<(outcome: JobProcessOutcome) => void>;
} {
  const kills: string[] = [];
  const ends: Array<(outcome: JobProcessOutcome) => void> = [];
  return {
    kills,
    ends,
    launch(request) {
      if (options.text) appendFileSync(request.logPath, options.text);
      let settle!: (outcome: JobProcessOutcome) => void;
      const done = new Promise<JobProcessOutcome>((resolve) => {
        settle = resolve;
      });
      ends.push(settle);
      return {
        pid: options.pid ?? 4242,
        done,
        kill() {
          kills.push(request.logPath);
          settle({ exitCode: null, signal: 'SIGTERM', error: null, durationMs: 5 });
        },
      };
    },
  };
}

const call = { argv: ['node', '-e', 'setInterval(() => {}, 1000)'], cwd: '' };

/** A real user task with host execution enabled, plus a launcher that never exits. */
function engineFixture(goal: string) {
  const { directory, store } = open();
  const artifacts = new ArtifactStore(directory);
  const ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60_000) };
  const launcher = fakeLauncher();
  const engine = new Engine(store, artifacts, owner, { launcher, alive: () => true });
  store.putRecord('connection', 'primary', {
    id: 'primary',
    label: 'Offline setup',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const priceProfile = {
    id: 'price',
    revision: 1,
    provider: 'openai',
    model: 'offline-model',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: zero,
      output: zero,
      cachedInput: zero,
      cacheWriteShort: zero,
      cacheWriteLong: zero,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: { kind: 'user-configured', reference: 'Offline job fixture' },
  };
  const taskId = randomUUID();
  const created = engine.userCreate(taskId, {
    connectionId: 'primary',
    connectionRevision: 1,
    budgetMicroUsd: 1000,
    maxOutputTokens: 100,
    priceProfile,
    mode: 'general',
    goal,
  });
  engine.userEnableHostExec({
    taskId,
    expectedRevision: created.task.revision,
    rootPath: root(),
  });
  return { store, engine, taskId };
}

describe('background jobs', () => {
  it('preserves multibyte output across a restart, a page break and a partial live code point', () => {
    const first = open();
    const authority = new JobAuthority(first.store);
    const job = authority.register({
      taskId: 'task-unicode',
      ownerEpoch: 1,
      operationId: 'op-unicode',
      argv: call.argv,
      cwd: '',
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
    });
    const path = authority.prepareLog(job.id);
    const output = Buffer.from('A中😀尾');
    appendFileSync(path, output.subarray(0, 6));
    const page = authority.tail(job.id, { maxBytes: 3 });
    expect(page).toMatchObject({ content: 'A', nextOffsetBytes: 1 });
    const remaining = authority.tail(job.id, { offsetBytes: 1 });
    expect(remaining).toMatchObject({ content: '中', nextOffsetBytes: 4 });
    const before = restart(first);
    const reopened = new JobAuthority(before.store);
    appendFileSync(path, output.subarray(6));
    expect(() => reopened.tail(job.id, { offsetBytes: 4, maxBytes: 2 })).toThrow(/four bytes/);
    const next = reopened.tail(job.id, { offsetBytes: 4, maxBytes: 5 });
    expect(next).toMatchObject({ content: '😀', nextOffsetBytes: 8 });
    const final = reopened.tail(job.id, { offsetBytes: 8 });
    expect(page.content + remaining.content + next.content + final.content).toBe(output.toString());
    expect(final.nextOffsetBytes).toBeNull();
  });

  it('shares a live completion on retry, rejects drift, and never adopts its own child', async () => {
    const { directory, store } = open();
    const authority = new JobAuthority(store);
    const launcher = fakeLauncher();
    const runner = new BackgroundJobRunner(authority, { launcher, alive: () => false });
    const input = {
      taskId: 'task-live',
      ownerEpoch: 1,
      operationId: 'operation-live',
      call,
      plan: { projectRoot: directory },
    };
    const started = runner.start(input);
    const retry = runner.start(input);
    expect(retry.done).toBe(started.done);
    expect(runner.reconcile()).toEqual({ adopted: [], orphaned: [] });
    expect(authority.get(started.record.id).adopted).toBe(false);
    expect(() =>
      runner.start({ ...input, call: { ...call, argv: ['node', '--version'] } }),
    ).toThrow(/different job/);
    expect(() => runner.start({ ...input, call: { ...call, timeoutMs: 5000 } })).toThrow(
      /different job/,
    );
    expect(launcher.ends).toHaveLength(1);
    launcher.ends[0]!({ exitCode: 0, signal: null, error: null, durationMs: 10 });
    await expect(retry.done).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(runner.start(input).record.status).toBe('COMPLETED');
    expect(launcher.ends).toHaveLength(1);
  });

  it('does not call a fast zero exit successful if the final log exceeded the limit', async () => {
    const { directory, store } = open();
    const authority = new JobAuthority(store);
    const launcher = fakeLauncher({ text: 'x'.repeat(1025) });
    const runner = new BackgroundJobRunner(authority, { launcher });
    const started = runner.start({
      taskId: 'task-limit',
      ownerEpoch: 1,
      operationId: 'operation-limit',
      call: { ...call, maxOutputBytes: 1024 },
      plan: { projectRoot: directory },
    });
    launcher.ends[0]!({ exitCode: 0, signal: null, error: null, durationMs: 1 });
    await expect(started.done).resolves.toMatchObject({
      status: 'FAILED',
      reason: 'OUTPUT_LIMIT',
      truncated: true,
      exitCode: 0,
      logBytes: 1025,
    });
    expect(authority.budget('task-limit')).toMatchObject({ jobsReserved: 0, jobsUsed: 1 });
  });

  it('does not invent an exit or leave a stale kill timer after losing an observer', async () => {
    vi.useFakeTimers();
    const { directory, store } = open();
    const authority = new JobAuthority(store);
    const kill = vi.fn();
    const launch = vi.fn(() => ({
      pid: 4321,
      kill,
      done: Promise.reject(new Error('observer lost')),
    }));
    const runner = new BackgroundJobRunner(authority, { launcher: { launch } });
    const input = {
      taskId: 'task-unobserved',
      ownerEpoch: 1,
      operationId: 'operation-lost',
      call,
      plan: { projectRoot: directory },
    };
    const started = runner.start(input);
    await expect(started.done).resolves.toMatchObject({
      status: 'UNKNOWN',
      settledAt: null,
      reason: 'RUNNER_FAILED: observer lost',
    });
    expect(runner.start(input).record.status).toBe('UNKNOWN');
    expect(launch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_500);
    expect(kill).not.toHaveBeenCalled();
    expect(authority.budget(input.taskId)).toMatchObject({ jobsReserved: 1, jobsUsed: 0 });
  });

  it('never signals or replays a recovered numeric pid and observes the original deadline', async () => {
    vi.useFakeTimers();
    const first = open();
    const before = new JobAuthority(first.store);
    const taskId = 'task-adopt-stop';
    const input = {
      taskId,
      ownerEpoch: 1,
      argv: call.argv,
      cwd: first.directory,
      timeoutMs: 1000,
      maxOutputBytes: 65536,
    };
    const jobs = Array.from({ length: 8 }, (_, i) => {
      const record = before.register({ ...input, operationId: 'op-' + i });
      return before.launch(record.id, 2_000_000_000 + i);
    });
    const second = restart(first);
    const authority = new JobAuthority(second.store);
    let alive = true;
    const launcher = fakeLauncher();
    const runner = new BackgroundJobRunner(authority, {
      launcher,
      alive: () => alive,
      pollMs: 100,
    });
    expect(runner.reconcile().adopted).toHaveLength(8);
    const stopped = await runner.stop(taskId, jobs[0]!.id);
    expect(stopped).toMatchObject({
      status: 'UNKNOWN',
      settledAt: null,
      stopCause: 'USER_CANCELLED',
      reason: 'PROCESS_IDENTITY_UNVERIFIED',
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(authority.get(jobs[1]!.id)).toMatchObject({
      status: 'UNKNOWN',
      settledAt: null,
      stopCause: 'JOB_TIMEOUT',
    });
    const start = (operationId: string) =>
      runner.start({
        taskId,
        ownerEpoch: 2,
        operationId,
        call: { ...call, timeoutMs: 1000 },
        plan: { projectRoot: second.directory },
      });
    expect(start('op-0').record.status).toBe('UNKNOWN');
    expect(() => start('new')).toThrow(/maximum number/);
    expect(launcher.ends).toHaveLength(0);
    alive = false;
    const fresh = start('new');
    expect(launcher.ends).toHaveLength(1);
    await runner.stop(taskId, fresh.record.id);
    expect(authority.get(jobs[0]!.id).settledAt).toBeNull();
    expect(second.store.events().filter((event) => event.type === 'job/settled')).toHaveLength(1);
  });
  it('never invents a settlement when the kernel dies before the exit is observed', () => {
    const first = open();
    const authority = new JobAuthority(first.store, { now: () => '2026-11-09T01:00:00.000Z' });
    const job = authority.register({
      taskId: 'task-crash',
      ownerEpoch: 1,
      operationId: 'op-crash',
      argv: call.argv,
      cwd: '',
      timeoutMs: 60_000,
      maxOutputBytes: 1_048_576,
    });
    authority.launch(job.id, 4242, '2026-11-09T01:00:01.000Z');
    appendFileSync(authority.prepareLog(job.id), 'partial output before the crash\n');
    // The kernel process dies here: no exit handler ever ran, so no settlement.
    const second = restart(first);
    const reopened = new JobAuthority(second.store);
    const reconciled = reopened.reconcile({ alive: () => false });
    expect(reconciled.orphaned.map((record) => record.id)).toEqual([job.id]);
    const record = reopened.get(job.id);
    expect(record.status).toBe('UNKNOWN');
    // Missing settlement is not a completion, so there is no end time to invent.
    expect(record.settledAt).toBeNull();
    expect(second.store.events().filter((event) => event.type === 'job/settled')).toHaveLength(0);
    expect(record.logBytes).toBe(0);

    // The retained output is still readable after the restart, byte for byte.
    const tail = reopened.tail(job.id);
    expect(tail.integrity).toBe('OK');
    expect(tail.content).toBe('partial output before the crash\n');
    expect(tail.totalBytes).toBe(Buffer.byteLength(tail.content));
    expect(tail.nextOffsetBytes).toBeNull();
  });

  it('adopts a process that is still alive and still tails its log after a restart', () => {
    const first = open();
    const before = new JobAuthority(first.store);
    const job = before.register({
      taskId: 'task-adopt',
      ownerEpoch: 1,
      operationId: 'op-adopt',
      argv: call.argv,
      cwd: '',
      timeoutMs: 60_000,
      maxOutputBytes: 1_048_576,
    });
    before.launch(job.id, 4242);
    appendFileSync(before.prepareLog(job.id), 'line one\nline two\n');

    const second = restart(first);
    const authority = new JobAuthority(second.store);
    const reconciled = authority.reconcile({ alive: (pid) => pid === 4242 });
    expect(reconciled.adopted.map((record) => record.status)).toEqual(['RUNNING']);
    const adopted = authority.get(job.id);
    expect(adopted.adopted).toBe(true);
    expect(adopted.settledAt).toBeNull();

    // Tail is byte-addressed, so the second page continues where the first ended.
    const page = authority.tail(job.id, { offsetBytes: 'line one\n'.length, maxBytes: 4 });
    expect(page.content).toBe('line');
    expect(page.nextOffsetBytes).toBe('line one\n'.length + 4);
    expect(page.totalBytes).toBe('line one\nline two\n'.length);
    expect(
      authority.tail(job.id, { offsetBytes: page.nextOffsetBytes!, maxBytes: 64 }).content,
    ).toBe(' two\n');
    expect(authority.records('task-adopt')[0]?.id).toBe(job.id);
  });

  it('charges one settlement when a stop and a late exit both arrive', async () => {
    const { directory, store } = open();
    const authority = new JobAuthority(store, { now: () => '2026-11-09T02:00:00.000Z' });
    const launcher = fakeLauncher({ text: 'hello\n' });
    const runner = new BackgroundJobRunner(authority, {
      launcher,
      alive: () => true,
      now: () => '2026-11-09T02:00:00.000Z',
    });
    const started = runner.start({
      taskId: 'task-cancel',
      ownerEpoch: 1,
      operationId: 'op-cancel',
      call,
      plan: { projectRoot: directory },
    });
    expect(started.record.status).toBe('RUNNING');
    expect(started.record.pid).toBe(4242);
    expect(authority.budget('task-cancel')).toEqual({
      taskId: 'task-cancel',
      jobsReserved: 1,
      jobsUsed: 0,
      timeMsReserved: 120_000,
      timeMsUsed: 0,
    });

    const stopped = await runner.stop('task-cancel', started.record.id);
    expect(stopped.status).toBe('KILLED');
    expect(authority.budget('task-cancel')).toMatchObject({
      jobsReserved: 0,
      jobsUsed: 1,
      timeMsUsed: 5,
    });

    // A second stop is a no-op; a late "exit" cannot settle or bill twice.
    await runner.stop('task-cancel', started.record.id);
    authority.settle(started.record.id, { status: 'COMPLETED', durationMs: 99 });
    expect(authority.budget('task-cancel')).toMatchObject({
      jobsReserved: 0,
      jobsUsed: 1,
      timeMsReserved: 0,
      timeMsUsed: 5,
    });
    expect(store.events().filter((event) => event.type === 'job/settled')).toHaveLength(1);
    expect(store.events().filter((event) => event.type === 'job/stop_requested')).toHaveLength(1);
  });

  it('keeps the job running when the parent task is cancelled', () => {
    const { store, engine, taskId } = engineFixture(
      'Prove that cancelling the task does not cancel its background job.',
    );
    const job = engine.userStartJob({
      taskId,
      operationId: 'op-parent-cancel',
      argv: call.argv,
      cwd: '',
    });
    expect(job.status).toBe('RUNNING');

    const state = store.getRecord<{ runId: string | null }>('user-state', taskId)!;
    engine.userStop({
      taskId,
      expectedOwnerEpoch: engine.view(taskId).task.ownerEpoch,
      expectedRunId: state.runId,
      action: 'CANCEL',
    });
    expect(engine.view(taskId).task.status).toBe('CANCELLED');
    const view = engine.userJobs({ taskId });
    expect(view.jobs).toHaveLength(1);
    expect(view.jobs[0]!.id).toBe(job.id);
    expect(view.jobs[0]!.status).toBe('RUNNING');
    expect(view.jobs[0]!.settledAt).toBeNull();
  });

  it('stops running jobs when the host-exec grant is revoked', async () => {
    const { engine, taskId } = engineFixture(
      'Revoking host execution must also stop jobs that already started.',
    );
    const job = engine.userStartJob({
      taskId,
      operationId: 'op-revoked',
      argv: call.argv,
      cwd: '',
    });
    expect(job.status).toBe('RUNNING');
    engine.userRevokeHostExec({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
    });
    // The kill is asynchronous; give the fake child a turn to report its exit.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const view = engine.userJobs({ taskId });
    expect(view.jobs[0]!.status).toBe('KILLED');
    expect(view.jobs[0]!.stopCause).toBe('HOST_EXEC_REVOKED');
    expect(view.jobs[0]!.settledAt).not.toBeNull();
    expect(() =>
      engine.userStartJob({ taskId, operationId: 'op-after-revoke', argv: call.argv, cwd: '' }),
    ).toThrow(/not enabled|not granted/i);
  });

  it('starts at most one process for one operation, even when the start is retried', () => {
    const { directory, store } = open();
    const authority = new JobAuthority(store);
    const inner = fakeLauncher();
    let launches = 0;
    const runner = new BackgroundJobRunner(authority, {
      launcher: {
        launch(request) {
          launches += 1;
          return inner.launch(request);
        },
      },
    });
    const start = () =>
      runner.start({
        taskId: 'task-once',
        ownerEpoch: 1,
        operationId: 'op-once',
        call,
        plan: { projectRoot: directory },
      });
    const first = start();
    const retried = start();
    expect(launches).toBe(1);
    expect(retried.record.id).toBe(first.record.id);
    expect(store.events().filter((event) => event.type === 'job/registered')).toHaveLength(1);
  });

  it('runs a real detached process, keeps its log on disk and settles the observed exit', async () => {
    const { directory, store } = open();
    const authority = new JobAuthority(store);
    // The real launcher: no pipe, output bound to the durable log file. The
    // child is detached, so this is the same seam production uses.
    const runner = new BackgroundJobRunner(authority);
    const started = runner.start({
      taskId: 'task-real',
      ownerEpoch: 1,
      operationId: 'op-real',
      call: {
        argv: ['node', '-e', 'console.log("detached-ok")'],
        cwd: '',
        timeoutMs: 20_000,
      },
      plan: {
        projectRoot: directory,
        env: hostExecEnvironment(process.env, {
          PATH: dirname(process.execPath) + ';' + (process.env.PATH ?? ''),
        }),
      },
    });
    const settled = await started.done;
    expect(settled.status).toBe('COMPLETED');
    expect(settled.exitCode).toBe(0);
    expect(settled.settledAt).not.toBeNull();
    // The durable log, not a pipe buffer, is what tail reads.
    const tail = authority.tail(settled.id);
    expect(tail.integrity).toBe('OK');
    expect(tail.content).toContain('detached-ok');
    expect(store.events().filter((event) => event.type === 'job/settled')).toHaveLength(1);
  });
});
