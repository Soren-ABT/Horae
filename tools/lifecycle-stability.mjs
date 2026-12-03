import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, cpus, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertClosed,
  completedResponse,
  FIXTURE_CONNECTION,
  modules,
  openInstrumented,
  prepareSeed,
  TASKS,
  verifySeed,
  protector,
} from './lifecycle-stability-fixture.mjs';
import {
  assessStability,
  hash,
  lifecycleCounts,
  mainResources,
  requiresRssExtension,
  treeIdentity,
} from './lifecycle-stability-metrics.mjs';

const defaultProtocol = 'research/lifecycle-architecture-audit-20261110/p08-resource-prereg.json';
const idle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function cleanup(root) {
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  assert.ok(basename(root).startsWith('horae-p08-stability-'));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
function resetRun(root, seed) {
  const target = resolve(root, 'run');
  assert.equal(dirname(target), resolve(root));
  assert.ok(basename(root).startsWith('horae-p08-stability-'));
  if (existsSync(target))
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  cpSync(join(seed, 'data'), target, { recursive: true, errorOnExist: true });
  return target;
}
function pinCount(dataDir) {
  const folder = join(dataDir, '.horae-writers');
  return existsSync(folder) ? readdirSync(folder).filter((p) => p.endsWith('.json')).length : 0;
}
function fixedTransport() {
  let phase = 'complete',
    calls = 0,
    active = 0,
    aborted = 0;
  const waiting = [];
  return {
    cancelPhase() {
      phase = 'cancel';
    },
    calls: () => ({ calls, active, aborted }),
    waitForCalls(count) {
      if (calls >= count) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const entry = {
          count,
          done() {
            clearTimeout(timer);
            resolve();
          },
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(entry), 1);
          reject(new Error('P08_FIXTURE_NOT_ENTERED'));
        }, 10000);
        waiting.push(entry);
      });
    },
    async fetch(_url, init) {
      calls++;
      active++;
      for (const entry of [...waiting])
        if (calls >= entry.count) {
          waiting.splice(waiting.indexOf(entry), 1);
          entry.done();
        }
      try {
        if (phase === 'complete') return completedResponse();
        return await new Promise((_resolve, reject) => {
          const abort = () => {
            aborted++;
            reject(Object.assign(new Error('P08 fixture cancellation'), { name: 'AbortError' }));
          };
          if (init.signal.aborted) abort();
          else init.signal.addEventListener('abort', abort, { once: true });
        });
      } finally {
        active--;
      }
    },
  };
}
async function cycle(dataDir, dist, m, protocol) {
  const instrument = await openInstrumented(dataDir, dist, m.KernelClient),
    client = instrument.client;
  const transport = fixedTransport();
  let exits = 0;
  const unsubscribe = client.onEvents(() => {});
  client.onStopped(() => {
    exits++;
  });
  const service = new m.DesktopService(client, dataDir, () => {}, protector(), true, {
    modelRequestTimeoutMs: 5000,
    modelFetch: (...args) => transport.fetch(...args),
  });
  let stopped = false;
  try {
    const workerOpened = await instrument.sample();
    await service.handle('desktop.runTask', TASKS.completed);
    await service.drain();
    assert.equal((await client.view(TASKS.completed)).task.status, 'ACCEPTED');
    transport.cancelPhase();
    await service.handle('desktop.runTask', TASKS.cancelled);
    await transport.waitForCalls(2);
    const probe = service.handle('desktop.testConnection', {
      connectionId: FIXTURE_CONNECTION,
      expectedRevision: 1,
    });
    await transport.waitForCalls(3);
    const claim = service.handle('desktop.browserClaim', { waitMs: 5000 });
    await idle(protocol.activeIdleMs);
    const active = {
      main: mainResources(false),
      worker: await instrument.sample(),
      lifecycle: lifecycleCounts(service, client),
      pins: pinCount(dataDir),
    };
    let stopUnconfirmed = false;
    try {
      await service.stopActive();
    } catch (error) {
      assert.match(error.message, /STOP_UNCONFIRMED/);
      stopUnconfirmed = true;
    }
    stopped = true;
    assert.equal(stopUnconfirmed, true);
    const probeResult = await probe;
    assert.equal(probeResult.code, 'CANCELLED');
    assert.equal(await claim, null);
    await service.drain();
    const completed = await client.view(TASKS.completed),
      cancelled = await client.view(TASKS.cancelled);
    assert.equal(completed.task.status, 'ACCEPTED');
    assert.equal(completed.budget.spent, 10);
    assert.equal(cancelled.task.status, 'CANCELLED');
    assert.equal(cancelled.budget.unknown, 10);
    const inventory = await client.request('control.stopState');
    assert.equal(inventory.unresolvedOperationIds.length, 1);
    assert.deepEqual(transport.calls(), { calls: 3, active: 0, aborted: 2 });
    const workerDrained = await instrument.sample();
    unsubscribe();
    instrument.closeTelemetry();
    await client.close();
    await idle(protocol.closedIdleMs);
    global.gc();
    await new Promise((resolve) => setImmediate(resolve));
    const counts = assertClosed(service, client);
    assert.equal(exits, 1);
    assert.equal(pinCount(dataDir), 0);
    assert.equal(await m.withOfflineMaintenance(dataDir, () => true), true);
    return {
      workerOpened,
      active,
      workerDrained,
      closed: mainResources(),
      lifecycleAfterClose: counts,
      pinsAfterClose: 0,
      workerExits: exits,
      fixtureCalls: transport.calls(),
      debt: {
        stopUnconfirmed,
        taskStatus: cancelled.task.status,
        unknown: cancelled.budget.unknown,
        unresolvedOperationIds: inventory.unresolvedOperationIds,
      },
      diskAfterWork: treeIdentity(dataDir),
    };
  } finally {
    if (!stopped) await service.stopActive().catch(() => {});
    await service.drain();
    unsubscribe();
    instrument.closeTelemetry();
    await client.close();
  }
}
export async function runStability({
  dist = 'dist',
  seed,
  protocolFile = defaultProtocol,
  extensionProtocolFile,
  label,
  output,
  onCycle = () => {},
}) {
  assert.equal(typeof global.gc, 'function', 'Run resource experiment with node --expose-gc');
  assert.ok(['baseline', 'candidate'].includes(label));
  const protocolBytes = readFileSync(protocolFile),
    protocol = JSON.parse(protocolBytes),
    manifest = verifySeed(seed);
  const extensionBytes = extensionProtocolFile ? readFileSync(extensionProtocolFile) : null;
  const extensionProtocol = extensionBytes ? JSON.parse(extensionBytes) : null;
  if (extensionProtocol) {
    assert.equal(extensionProtocol.originalProtocolSha256, hash(protocolBytes));
    assert.equal(extensionProtocol.additionalCycles, 24);
    assert.equal(extensionProtocol.sameThresholds, true);
  }
  const m = await modules(dist),
    build = treeIdentity(resolve(dist));
  const root = mkdtempSync(join(tmpdir(), 'horae-p08-stability-'));
  const report = {
    kind: 'fixed-data-resource-stability-v1',
    label,
    status: 'RUNNING',
    startedAt: new Date().toISOString(),
    protocolFile,
    protocolHash: hash(protocolBytes),
    extensionProtocol: extensionProtocolFile
      ? { file: extensionProtocolFile, sha256: hash(extensionBytes) }
      : null,
    toolIdentity: [
      'lifecycle-stability.mjs',
      'lifecycle-stability-fixture.mjs',
      'lifecycle-stability-metrics.mjs',
      'lifecycle-stability-worker.mjs',
    ].map((file) => ({
      file: 'tools/' + file,
      sha256: hash(readFileSync(new URL('./' + file, import.meta.url))),
    })),
    seedIdentity: manifest.identity,
    buildIdentity: build.sha256,
    buildFiles: build.files,
    machine: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      logicalCpus: cpus().length,
      totalMemory: totalmem(),
    },
    extraTelemetryMessagePortsPerLiveWorker: 2,
    syntheticTransportOnly: true,
    fixtureResetIsProductGc: false,
    samples: [],
  };
  mkdirSync(dirname(resolve(output)), { recursive: true });
  assert.equal(existsSync(output), false, 'Never overwrite an earlier experiment');
  const save = () => writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  save();
  try {
    global.gc();
    report.initial = mainResources();
    const originalCycles = protocol.warmupCycles + protocol.measurementCycles;
    let totalCycles = originalCycles;
    for (let index = 0; index < totalCycles; index++) {
      const dataDir = resetRun(root, seed),
        entry = treeIdentity(dataDir);
      assert.deepEqual(entry, manifest.identity, 'Fixed-data entry has drifted');
      const sample = {
        cycle: index + 1,
        phase:
          index < protocol.warmupCycles
            ? 'warmup'
            : index < originalCycles
              ? 'measurement'
              : 'rss-diagnostic-extension',
        entryIdentity: entry.sha256,
        ...(await cycle(dataDir, dist, m, protocol)),
      };
      for (const name of [
        'MessagePort',
        'Timeout',
        'Immediate',
        'FSReqCallback',
        'Worker',
        'PROCESSWRAP',
      ])
        assert.ok(
          (sample.closed.activeResources[name] ?? 0) <= (report.initial.activeResources[name] ?? 0),
          'Closed active resource leaked: ' + name,
        );
      report.samples.push(sample);
      if (index + 1 === originalCycles) {
        report.assessment = assessStability(report.samples, protocol);
        if (extensionProtocol && requiresRssExtension(report.assessment)) {
          totalCycles += extensionProtocol.additionalCycles;
          report.extensionTriggeredAtCycle = originalCycles;
        }
      }
      save();
      onCycle(sample);
    }
    assert.equal(
      treeIdentity(resolve(dist)).sha256,
      build.sha256,
      'Build changed during resource measurement',
    );
    verifySeed(seed);
    if (report.extensionTriggeredAtCycle) {
      report.extensionAssessment = assessStability(report.samples, {
        ...protocol,
        warmupCycles: originalCycles,
        measurementCycles: extensionProtocol.additionalCycles,
      });
      report.extensionAssessment.replacesOriginalExit = false;
    }
    report.status = report.assessment.passed
      ? 'PASSED_PREREGISTERED_FIXED_DATA_EXIT'
      : report.extensionAssessment?.passed
        ? 'FAILED_ORIGINAL_RSS_EXIT_EXTENDED_STABLE'
        : 'FAILED_STEADY_STATE_THRESHOLD';
    return report;
  } catch (error) {
    report.status = 'FAILED';
    report.error = { name: error.name, message: error.message, stack: error.stack };
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    save();
    cleanup(root);
  }
}
async function main() {
  const args = process.argv.slice(2),
    value = (name) => {
      const i = args.indexOf(name);
      return i < 0 ? undefined : args[i + 1];
    };
  if (args.includes('--prepare-seed')) {
    const identity = await prepareSeed(
      resolve(value('--seed')),
      resolve(value('--dist') ?? 'dist'),
    );
    console.log(
      JSON.stringify({
        seed: value('--seed'),
        sha256: identity.sha256,
        files: identity.files.length,
      }),
    );
    return;
  }
  const result = await runStability({
    dist: value('--dist') ?? 'dist',
    seed: resolve(value('--seed')),
    label: value('--label'),
    output: resolve(value('--output')),
    extensionProtocolFile: value('--extension-protocol'),
    onCycle: (sample) =>
      console.log(
        JSON.stringify({
          cycle: sample.cycle,
          phase: sample.phase,
          heap: sample.closed.heapUsed,
          rss: sample.closed.rss,
          handles: sample.closed.handleCount,
        }),
      ),
  });
  console.log(
    JSON.stringify({
      status: result.status,
      assessment: result.assessment,
      extensionAssessment: result.extensionAssessment,
    }),
  );
  if (!result.assessment.passed) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
