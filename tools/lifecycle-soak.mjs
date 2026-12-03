import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import {
  ArtifactStore,
  StreamSpool,
  withOfflineMaintenance,
} from '../dist/packages/storage/src/index.js';
import { canonicalJson } from '../dist/packages/contracts/src/index.js';
import { executeReleasedProjectTool } from '../dist/packages/kernel/src/project-runner.js';
import {
  executeProjectRead,
  projectReadReceipt,
} from '../dist/packages/kernel/src/project-read-protocol.js';
import { runServiceCycles } from './lifecycle-service-cycles.mjs';

const digest = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' || value instanceof Uint8Array ? value : canonicalJson(value))
    .digest('hex');
function price() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'lifecycle-fixed',
    revision: 1,
    provider: 'openai',
    model: 'lifecycle-fixture',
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
    inputTokenCeiling: 100000,
    outputTokenCeiling: 100,
    provenance: {
      kind: 'user-configured',
      reference: 'Deterministic lifecycle fixture; no provider invoice',
    },
  };
}
function proposal(kind, message) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
  };
}
function pinFiles(dataDir) {
  const directory = join(dataDir, '.horae-writers');
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith('.json'))
        .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')))
    : [];
}
function disk(dataDir) {
  const artifacts = join(dataDir, 'artifacts');
  const files = existsSync(artifacts)
    ? readdirSync(artifacts).filter((name) => /^[a-f0-9]{64}$/.test(name))
    : [];
  return {
    artifactFiles: files.length,
    artifactBytes: files.reduce((sum, file) => sum + statSync(join(artifacts, file)).size, 0),
    databaseBytes: ['horae.db', 'horae.db-wal', 'horae.db-shm'].reduce(
      (sum, name) =>
        sum + (existsSync(join(dataDir, name)) ? statSync(join(dataDir, name)).size : 0),
      0,
    ),
  };
}
function resources(handles) {
  const memory = process.memoryUsage(),
    active = {};
  for (const name of process.getActiveResourcesInfo()) active[name] = (active[name] ?? 0) + 1;
  let handleCount = null;
  if (handles && process.platform === 'win32') {
    try {
      handleCount = Number(
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-Process -Id ${process.pid}).HandleCount`,
          ],
          { windowsHide: true, timeout: 5000, encoding: 'utf8' },
        ).trim(),
      );
    } catch {
      /* Optional OS telemetry, never a lifecycle assertion. */
    }
  }
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
    maxRssKiB: process.resourceUsage().maxRSS,
    activeResources: active,
    handleCount,
  };
}
function writeStream(dataDir, turn, output) {
  const writer = StreamSpool.create(dataDir, turn.execution.operationId);
  try {
    writer.append({
      type: 'model-request',
      version: 1,
      operationId: turn.execution.operationId,
      taskId: turn.execution.taskId,
      requestArtifactHash: turn.execution.requestArtifactHash,
      priceProfileHash: turn.execution.priceProfileHash,
    });
    writer.append({
      type: 'native',
      provider: 'openai',
      raw: {
        type: 'response.completed',
        response: {
          id: 'fixture-' + turn.execution.operationId,
          status: 'completed',
          model: 'lifecycle-fixture',
          service_tier: 'default',
          usage: {
            input_tokens: 4,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens: 2,
            total_tokens: 6,
          },
          output: [
            { type: 'message', content: [{ type: 'output_text', text: canonicalJson(output) }] },
          ],
        },
      },
    });
    return writer.seal({ state: 'completed' }).artifact.hash;
  } finally {
    writer.close();
  }
}
class ActorWorkload {
  pending = 0;
  maximumPending = 0;
  observedExits = 0;
  eventSequence = 0;
  subscriptions = 0;
  modelSettlements = 0;
  restarts = 0;
  toolRecoveries = 0;
  samples = [];
  cancellation = [];
  constructor(root, rounds, options) {
    this.root = root;
    this.dataDir = join(root, 'data');
    this.rounds = rounds;
    this.options = options;
    this.artifacts = new ArtifactStore(this.dataDir);
  }
  async request(kind, input) {
    this.pending++;
    this.maximumPending = Math.max(this.maximumPending, this.pending);
    try {
      return await this.client.request(kind, input);
    } finally {
      this.pending--;
    }
  }
  async open() {
    this.client = await KernelClient.open(this.dataDir);
    this.subscriptions = 2;
    this.unsubscribeEvents = this.client.onEvents((sequence) => {
      assert.ok(sequence >= this.eventSequence);
      this.eventSequence = sequence;
    });
    this.unsubscribeStop = this.client.onStopped(() => {
      this.observedExits++;
    });
  }
  async closeClient() {
    if (!this.client) return;
    this.unsubscribeEvents?.();
    await this.client.close();
    this.unsubscribeStop?.();
    this.subscriptions = 0;
    this.client = undefined;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(this.pending, 0);
  }
  async mutate(kind, input, extra = {}) {
    return (
      await this.request('control.user' + kind, {
        id: randomUUID(),
        hash: digest({ kind, input }),
        input,
        ...extra,
      })
    ).result;
  }
  state(taskId = this.taskId) {
    return this.request('control.userTask', { taskId });
  }
  view(taskId = this.taskId) {
    return this.request('view', taskId);
  }
  async initialize() {
    await this.open();
    const file = this.artifacts.put('Exact lifecycle source: α, 中文, no external model.\n');
    this.sourceBytes = file.size;
    const createdAt = new Date().toISOString(),
      manifest = this.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt,
          consistency: 'per-file-capture',
          entries: [{ path: 'facts.txt', artifactHash: file.hash, size: file.size }],
          totalBytes: file.size,
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      );
    const sourceRoot = join(this.root, 'source');
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'facts.txt'), this.artifacts.read(file.hash));
    const summary = {
      id: 'lifecycle-source',
      label: 'Lifecycle immutable source',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    };
    await this.request('control.projectRegister', {
      id: randomUUID(),
      hash: digest(summary),
      input: { summary, sourceRoot },
    });
    await this.request('connection.save', {
      expectedRevision: null,
      record: {
        id: 'lifecycle',
        label: 'Deterministic offline model',
        provider: 'openai',
        model: 'lifecycle-fixture',
        revision: 1,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    this.taskId = await this.createTask('long task');
  }
  async createTask(label) {
    const taskId = randomUUID(),
      input = {
        mode: 'general',
        goal: `Inspect exact source for ${label}.`,
        connectionId: 'lifecycle',
        connectionRevision: 1,
        budgetMicroUsd: 1000000,
        maxOutputTokens: 100,
        projectSnapshotId: 'lifecycle-source',
        priceProfile: price(),
      };
    await this.mutate('Create', input, { taskId });
    return taskId;
  }
  async start(taskId = this.taskId) {
    const view = await this.view(taskId);
    await this.mutate('Start', { taskId, expectedRevision: view.task.revision, maxSteps: 100 });
  }
  async issue(taskId = this.taskId) {
    const state = await this.state(taskId),
      turn = await this.request('user.nextTurn', {
        id: randomUUID(),
        taskId,
        ownerEpoch: state.view.task.ownerEpoch,
        runId: state.run.id,
      });
    assert.ok(turn.execution, `No model admission: ${turn.reason}`);
    await this.request('model.release', {
      id: randomUUID(),
      taskId,
      ownerEpoch: turn.view.task.ownerEpoch,
      operationId: turn.execution.operationId,
    });
    return turn;
  }
  async settle(turn, output, replay = false) {
    const streamArtifactHash = writeStream(this.dataDir, turn, output),
      view = await this.view(turn.execution.taskId);
    const input = {
      id: randomUUID(),
      taskId: turn.execution.taskId,
      ownerEpoch: view.task.ownerEpoch,
      operationId: turn.execution.operationId,
      streamArtifactHash,
    };
    const result = await this.request('model.result', input);
    this.modelSettlements++;
    if (replay) {
      const second = await this.request('model.result', input);
      assert.deepEqual(second, result);
    }
    return result;
  }
  async releaseTool(taskId = this.taskId) {
    const view = await this.view(taskId),
      issued = await this.request('user.toolNext', {
        id: randomUUID(),
        taskId,
        ownerEpoch: view.task.ownerEpoch,
      });
    assert.equal(issued.released, true);
    assert.ok(issued.descriptor);
    return issued;
  }
  proof(issued) {
    const result = executeProjectRead(
      this.dataDir,
      issued.descriptor.summary,
      issued.descriptor.call,
    );
    const resultHash = this.artifacts.put(canonicalJson(result)).hash;
    return this.artifacts.put(canonicalJson(projectReadReceipt(issued.descriptor, resultHash)))
      .hash;
  }
  async settleProof(issued, hash, replay = false) {
    const taskId = issued.request.taskId,
      view = await this.view(taskId),
      input = {
        id: randomUUID(),
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        requestId: issued.request.id,
        receiptArtifactHash: hash,
      };
    const result = await this.request('user.toolResult', input);
    if (replay) assert.deepEqual(await this.request('user.toolResult', input), result);
    return result;
  }
  async resume() {
    const state = await this.state();
    assert.equal(state.run.state, 'PAUSED');
    await this.mutate('Resume', {
      taskId: this.taskId,
      expectedRevision: state.view.task.revision,
      runId: state.run.id,
    });
  }
  async pauseResume() {
    await this.mutate('Pause', {
      taskId: this.taskId,
      expectedRevision: (await this.view()).task.revision,
    });
    await this.resume();
  }
  async modelRestart(round) {
    const before = await this.view(),
      turn = await this.issue();
    await this.closeClient();
    await this.open();
    this.restarts++;
    const recovered = await this.view(),
      operation = recovered.operations.find((value) => value.id === turn.execution.operationId);
    assert.equal(operation.status, 'UNKNOWN');
    assert.equal(recovered.budget.unknown, 10);
    const retriedRelease = await this.request('model.release', {
      id: randomUUID(),
      taskId: this.taskId,
      ownerEpoch: recovered.task.ownerEpoch,
      operationId: operation.id,
    });
    assert.equal(retriedRelease.released, false);
    assert.equal(
      (await this.view()).operations.find((value) => value.id === operation.id).status,
      'UNKNOWN',
    );
    await this.sample('model-unknown', round);
    await this.settle(turn, proposal('progress', `Late original model result ${round}`), true);
    assert.equal((await this.view()).budget.spent, before.budget.spent + 10);
    assert.equal((await this.view()).budget.unknown, 0);
    await this.resume();
  }
  async toolRestart(issued, round) {
    const oldProof = this.proof(issued);
    await this.closeClient();
    await this.open();
    this.restarts++;
    const state = await this.state(),
      request = state.toolRequests.find((value) => value.id === issued.request.id);
    assert.equal(request.state, 'RECOVERY_REQUIRED');
    const input = {
      id: randomUUID(),
      taskId: this.taskId,
      ownerEpoch: state.view.task.ownerEpoch,
      requestId: request.id,
    };
    const recovered = await this.request('user.toolRecover', input);
    this.toolRecoveries++;
    assert.equal(recovered.request.id, request.id);
    assert.notEqual(recovered.descriptor.attemptId, issued.descriptor.attemptId);
    assert.equal((await this.request('user.toolRecover', input)).released, false);
    await assert.rejects(
      this.settleProof(issued, oldProof),
      (error) => error.code === 'TOOL_RECEIPT_MISMATCH',
    );
    await this.settleProof(recovered, this.proof(recovered), true);
    await this.resume();
    await this.sample('tool-recovered', round);
  }
  async cycle(round) {
    const turn = await this.issue();
    await this.settle(turn, {
      ...proposal('tool', `Read source at logical round ${round}`),
      tool: { name: 'project.read', arguments: { path: 'facts.txt' } },
    });
    const issued = await this.releaseTool();
    if (this.options.recovery && round === Math.max(2, Math.floor(this.rounds / 2)))
      await this.toolRestart(issued, round);
    else await executeReleasedProjectTool(this.client, this.dataDir, issued);
    await this.settle(
      await this.issue(),
      proposal('progress', `Recorded exact evidence at round ${round}`),
      round % 8 === 0,
    );
  }
  async sample(phase, round) {
    const view = await this.view(),
      state = await this.state();
    this.samples.push({
      phase,
      round,
      elapsedMs: performance.now() - this.started,
      ...resources(this.options.handles),
      ...disk(this.dataDir),
      pins: pinFiles(this.dataDir),
      pending: this.pending,
      subscriptions: this.subscriptions,
      operations: view.operations.length,
      budget: view.budget,
      toolBudget: state.toolBudget,
      operationStates: Object.fromEntries(
        ['ADMITTED', 'DISPATCHED', 'SUCCEEDED', 'FAILED', 'UNKNOWN'].map((status) => [
          status,
          view.operations.filter((op) => op.status === status).length,
        ]),
      ),
    });
  }
  async run() {
    this.started = performance.now();
    await this.initialize();
    await this.sample('initialized', 0);
    for (let round = 1; round <= this.rounds; round++) {
      if ((round - 1) % 32 === 0) {
        if (round > 1)
          await this.mutate('Append', {
            taskId: this.taskId,
            expectedRevision: (await this.view()).task.revision,
            message: `Continue bounded segment ${(round - 1) / 32 + 1}`,
          });
        await this.start();
      }
      await this.cycle(round);
      if (this.options.recovery && round === Math.max(1, Math.floor(this.rounds / 4)))
        await this.modelRestart(round);
      if (round % 16 === 0 && round % 32 !== 0 && round < this.rounds) await this.pauseResume();
      if (round % 32 === 0 || round === this.rounds) {
        await this.settle(
          await this.issue(),
          proposal('candidate', `Delivered bounded segment through round ${round}`),
        );
        assert.equal((await this.state()).run.reason, 'DELIVERED');
      }
      if (round % this.options.sampleEvery === 0 || round === this.rounds)
        await this.sample('round', round);
    }
    const state = await this.state(),
      view = await this.view();
    assert.equal(view.operations.length, this.modelSettlements);
    assert.equal(view.budget.spent, this.modelSettlements * 10);
    assert.equal(view.budget.unknown, 0);
    assert.equal(view.budget.reserved, 0);
    assert.equal(state.toolBudget.callsAllocated, this.rounds + this.toolRecoveries);
    assert.equal(
      state.toolBudget.scannedBytesUsed,
      (this.rounds + this.toolRecoveries) * this.sourceBytes,
    );
    assert.equal(state.toolBudget.resultBytesReserved, 0);
    assert.equal(state.toolBudget.scannedBytesReserved, 0);
    this.main = {
      taskId: this.taskId,
      operations: view.operations.length,
      budget: view.budget,
      toolBudget: state.toolBudget,
      modelSettlements: this.modelSettlements,
    };
    await this.cancelLate('model');
    await this.cancelLate('tool');
  }
  async cancelLate(family) {
    const taskId = await this.createTask('cancel-' + family);
    await this.start(taskId);
    const turn = await this.issue(taskId);
    let issued;
    if (family === 'tool') {
      await this.settle(turn, {
        ...proposal('tool', 'Read before cancellation'),
        tool: { name: 'project.read', arguments: { path: 'facts.txt' } },
      });
      issued = await this.releaseTool(taskId);
    }
    const state = await this.state(taskId);
    await this.mutate('Stop', {
      taskId,
      expectedRunId: state.run.id,
      expectedOwnerEpoch: state.view.task.ownerEpoch,
      expectedRevision: state.view.task.revision,
      action: 'CANCEL',
    });
    if (issued) await this.settleProof(issued, this.proof(issued), true);
    else await this.settle(turn, proposal('candidate', 'Late original after cancellation'), true);
    const after = await this.state(taskId),
      view = await this.view(taskId);
    assert.equal(view.task.status, 'CANCELLED');
    assert.equal(view.budget.spent, 10);
    assert.equal(view.operations.length, 1);
    if (issued)
      assert.equal(
        after.toolRequests.find((request) => request.id === issued.request.id).historical,
        true,
      );
    assert.equal(after.state.candidate, null);
    this.cancellation.push({
      family,
      taskId,
      status: view.task.status,
      budget: view.budget,
      lateResultArchived: true,
      originalOperationId: turn.execution.operationId,
    });
  }
  async close() {
    await this.closeClient();
    this.artifacts.close();
    assert.deepEqual(pinFiles(this.dataDir), []);
    assert.equal(this.subscriptions, 0);
    assert.equal(this.pending, 0);
    assert.equal(await withOfflineMaintenance(this.dataDir, () => true), true);
  }
}
function finalDatabase(dataDir) {
  const db = new Database(join(dataDir, 'horae.db'), { readonly: true, fileMustExist: true });
  try {
    return {
      records: db
        .prepare('SELECT kind,count(*) AS count FROM records GROUP BY kind ORDER BY kind')
        .all(),
      receipts: db.prepare('SELECT count(*) AS count FROM receipts').get().count,
      events: db.prepare('SELECT count(*) AS count FROM events').get().count,
    };
  } finally {
    db.close();
  }
}
function buildIdentity() {
  const paths = [
    'packages/kernel/src/engine.js',
    'packages/kernel/src/index.js',
    'packages/kernel/src/worker.js',
    'packages/kernel/src/project-runner.js',
    'packages/control/src/service.js',
    'packages/storage/src/maintenance.js',
  ];
  return paths.map((path) => ({
    file: 'dist/' + path,
    sha256: digest(readFileSync(resolve('dist', path))),
  }));
}
function cleanup(root) {
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  assert.ok(basename(root).startsWith('horae-lifecycle-soak-'));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
export async function runLifecycleSoak(options = {}) {
  const settings = {
    rounds: 64,
    recovery: true,
    sampleEvery: 8,
    handles: true,
    serviceCycles: 8,
    ...options,
  };
  assert.ok(Number.isInteger(settings.rounds) && settings.rounds >= 4 && settings.rounds <= 256);
  const root = mkdtempSync(join(tmpdir(), 'horae-lifecycle-soak-')),
    before = resources(settings.handles),
    startedAt = new Date().toISOString();
  const workload = new ActorWorkload(root, settings.rounds, settings);
  try {
    await workload.run();
    await workload.close();
    const afterActor = resources(settings.handles),
      database = finalDatabase(workload.dataDir);
    const service = await runServiceCycles(root, settings.serviceCycles);
    await new Promise((resolve) => setImmediate(resolve));
    return {
      version: 1,
      kind: 'deterministic-lifecycle-soak',
      realLlmQuality: false,
      settings,
      startedAt,
      finishedAt: new Date().toISOString(),
      node: process.version,
      build: buildIdentity(),
      main: workload.main,
      cancellation: workload.cancellation,
      samples: workload.samples,
      database,
      disk: disk(workload.dataDir),
      before,
      afterActor,
      afterAll: resources(settings.handles),
      service,
      resources: {
        pendingAfterClose: workload.pending,
        subscriptionsAfterClose: workload.subscriptions,
        observedWorkerExits: workload.observedExits,
        restarts: workload.restarts,
        maximumPending: workload.maximumPending,
        producerPinsAfterClose: 0,
        maintenanceAdmitted: true,
      },
    };
  } finally {
    await workload.close();
    cleanup(root);
  }
}
async function main() {
  const args = process.argv.slice(2),
    value = (name) => {
      const index = args.indexOf(name);
      return index < 0 ? undefined : args[index + 1];
    };
  const output = resolve(
    value('--output') ??
      'research/lifecycle-architecture-audit-20261110/lifecycle-soak-result.json',
  );
  const options = { rounds: args.includes('--rounds') ? Number(value('--rounds')) : 64 };
  const result = await runLifecycleSoak(options);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  console.log(
    JSON.stringify({
      output,
      rounds: result.settings.rounds,
      operations: result.main.operations,
      tools: result.main.toolBudget.callsAllocated,
      resources: result.resources,
      serviceCycles: result.service.count,
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
