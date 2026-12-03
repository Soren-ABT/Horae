import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { taskPacks } from '../dist/packages/verification/src/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const daemonPath = join(root, 'dist', 'apps', 'daemon', 'src', 'main.js');

/** Test/demo transport over an inherited stdio pipe, never a public control endpoint. */
export class DaemonProcess {
  constructor(dataDir, leaseMs = 1000) {
    this.messages = [];
    this.waiters = new Set();
    this.failure = undefined;
    this.stderr = '';
    this.exited = false;
    this.process = spawn(
      process.execPath,
      [daemonPath, '--stdio', '--data-dir', dataDir, '--lease-ms', String(leaseMs)],
      {
        cwd: root,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const lines = createInterface({ input: this.process.stdout });
    this.process.stderr.setEncoding('utf8').on('data', (chunk) => {
      this.stderr += chunk;
    });
    lines.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        this.messages.push(message);
        for (const waiter of this.waiters) {
          if (waiter.matches(message)) {
            this.waiters.delete(waiter);
            clearTimeout(waiter.timer);
            waiter.resolve(message);
          }
        }
      } catch (error) {
        this.fail(new Error(`Invalid daemon response: ${error.message}`));
      }
    });
    this.process.on('error', (error) => this.fail(error));
    this.closed = new Promise((resolveClosed) => {
      this.process.on('close', (code, signal) => {
        this.exited = true;
        this.fail(new Error(`Daemon exited (${code ?? signal}): ${this.stderr.trim()}`));
        resolveClosed({ code, signal });
      });
    });
  }

  fail(error) {
    this.failure = error;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }

  waitFor(matches, timeoutMs = 10_000) {
    const found = this.messages.find(matches);
    if (found) return Promise.resolve(found);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolveWait, reject) => {
      const waiter = { matches, resolve: resolveWait, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(`Timed out waiting for daemon: ${this.stderr.trim()}`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  ready() {
    return this.waitFor((message) => message.event === 'ready');
  }

  async request(method, params) {
    const id = randomUUID();
    const response = this.waitFor((message) => message.id === id);
    this.process.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    const message = await response;
    if (message.error)
      throw Object.assign(new Error(message.error.message), { code: message.error.code });
    return message.result;
  }

  command(type, payload, id = randomUUID()) {
    return this.request('command', { id, protocolVersion: 1, type, payload });
  }

  async kill() {
    if (!this.exited) this.process.kill('SIGKILL');
    return this.closed;
  }

  async close() {
    if (!this.exited) await this.request('close');
    return this.closed;
  }
}

export async function createTask(daemon, taskId, mode = 'coding') {
  const pack = taskPacks[mode];
  return daemon.command('task.create', {
    taskId,
    mode,
    title: pack.title,
    budgetLimit: 20,
    criteria: pack.criteria,
    allowedCapabilities: ['fixture.produce'],
    modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
  });
}

export function effectFiles(dataDir) {
  const path = join(dataDir, 'fixture-effects');
  return existsSync(path) ? readdirSync(path).filter((name) => name.endsWith('.json')) : [];
}

async function demonstrate(dataDir, phase) {
  const taskId = randomUUID();
  const first = new DaemonProcess(dataDir);
  let restarted;
  try {
    await first.ready();
    await createTask(first, taskId);
    // Attach rejection handling before killing the process at an intentional barrier.
    const interrupted = first
      .request('runFixture', { taskId, pauseAt: phase })
      .catch((error) => error);
    const barrier = await first.waitFor(
      (message) => message.event === 'barrier' && message.phase === phase,
    );
    await first.kill();
    await interrupted;
    await delay(1150); // The dead owner's durable lease must expire before takeover.
    restarted = new DaemonProcess(dataDir);
    await restarted.ready();
    const before = await restarted.request('view', taskId);
    assert.equal(before.operations.length, 1);
    assert.equal(before.operations[0].id, barrier.operationId);
    assert.equal(before.operations[0].status, phase === 'after-effect' ? 'DISPATCHED' : 'ADMITTED');
    assert.equal(before.operations[0].actualCost, null);
    const result = await restarted.request('runFixture', { taskId });
    assert.equal(result.task.status, 'ACCEPTED');
    assert.equal(result.operations.length, 1);
    assert.equal(result.operations[0].id, barrier.operationId);
    assert.equal(result.budget.spent, 1);
    assert.equal(result.budget.available, 19);
    assert.deepEqual(effectFiles(dataDir), [`${barrier.operationId}.json`]);
    const events = await restarted.request('events', taskId);
    assert.equal(events.filter((event) => event.type === 'OperationSettled').length, 1);
    await restarted.close();
    return {
      phase,
      source: 'mock-only-g0',
      killedRealProcess: true,
      taskId,
      operationId: barrier.operationId,
      operationCount: result.operations.length,
      effectReceiptCount: effectFiles(dataDir).length,
      status: result.task.status,
      budget: result.budget,
      dataDir,
    };
  } finally {
    await first.kill();
    await restarted?.kill();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const directory = mkdtempSync(join(tmpdir(), 'horae-crash-demo-'));
    const results = [];
    for (const phase of ['after-admission', 'after-effect']) {
      results.push(await demonstrate(join(directory, phase), phase));
    }
    process.stdout.write(
      `${JSON.stringify({ demonstration: 'real process crash, mock fixture tool', results }, null, 2)}\n`,
    );
  } catch (error) {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
