import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function treeIdentity(directory) {
  const files = [];
  function walk(folder) {
    for (const name of readdirSync(folder).sort()) {
      const file = join(folder, name),
        info = lstatSync(file);
      assert.equal(info.isSymbolicLink(), false, 'Fixture paths cannot be links');
      if (info.isDirectory()) walk(file);
      else
        files.push({
          path: relative(directory, file).replaceAll('\\', '/'),
          bytes: info.size,
          sha256: hash(readFileSync(file)),
        });
    }
  }
  walk(directory);
  return {
    sha256: hash(JSON.stringify(files)),
    bytes: files.reduce((n, f) => n + f.bytes, 0),
    files,
  };
}
export function resourceCounts() {
  const counts = {};
  for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}
export function mainResources(handles = true) {
  let handleCount = null;
  if (handles && process.platform === 'win32') {
    handleCount = Number(
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${process.pid}).HandleCount`,
        ],
        { encoding: 'utf8', timeout: 5000, windowsHide: true },
      ).trim(),
    );
    assert.ok(Number.isSafeInteger(handleCount) && handleCount > 0);
  }
  return { ...process.memoryUsage(), activeResources: resourceCounts(), handleCount };
}
const serviceFields = [
  'jobs',
  'aborts',
  'executionReconciliations',
  'inboxPumps',
  'inboxWakeups',
  'reasoningWakeups',
  'reasoningPumps',
  'pendingMutations',
  'projectImports',
  'knowledgeImports',
  'scheduledByTask',
];
const ownerFields = {
  scheduled: ['launching'],
  network: ['jobs'],
  connectionProbes: ['active'],
  clusterSupervisor: ['watchers', 'workers', 'wakeups', 'sleepers', 'rootWakeKeys'],
  pdfCoordinator: [
    'jobs',
    'cancellation',
    'renders',
    'cache',
    'unconfirmedRenders',
    'unconfirmedImports',
  ],
  attachmentCoordinator: ['jobs', 'cancellations', 'unknown'],
  browserQueue: ['entries', 'waiters'],
  modelResources: ['activeTests'],
};
export function lifecycleCounts(service, client) {
  const result = {};
  function count(owner, field, key) {
    const value = owner?.[field];
    assert.ok(
      value instanceof Map || value instanceof Set,
      'Missing instrumentation collection: ' + key,
    );
    result[key] = value.size;
  }
  for (const field of serviceFields) count(service, field, 'service.' + field);
  for (const [owner, fields] of Object.entries(ownerFields))
    for (const field of fields) count(service[owner], field, owner + '.' + field);
  for (const field of ['pending', 'eventListeners', 'stopListeners'])
    count(client, field, 'client.' + field);
  result['scheduled.timer'] = Number(service.scheduled.timer !== undefined);
  result['scheduled.pass'] = Number(service.scheduled.pass !== undefined);
  return result;
}
export function assertDrained(counts) {
  for (const [name, count] of Object.entries(counts))
    assert.equal(count, 0, 'Lifecycle residue: ' + name);
}
export function slope(values) {
  const meanX = (values.length - 1) / 2,
    meanY = values.reduce((a, b) => a + b, 0) / values.length;
  let numerator = 0,
    denominator = 0;
  values.forEach((y, x) => {
    numerator += (x - meanX) * (y - meanY);
    denominator += (x - meanX) ** 2;
  });
  return denominator ? numerator / denominator : 0;
}
export function median(values) {
  const ordered = [...values].sort((a, b) => a - b),
    mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
}
export function assessStability(samples, protocol) {
  assert.equal(samples.length, protocol.warmupCycles + protocol.measurementCycles);
  const steady = samples.slice(protocol.warmupCycles),
    window = protocol.windowCycles;
  const definitions = {
    mainPostGcHeap: [(s) => s.closed.heapUsed, 'mainHeap'],
    workerDrainedHeap: [(s) => s.workerDrained.memory.heapUsed, 'workerHeap'],
    processRss: [(s) => s.closed.rss, 'rss'],
    handles: [(s) => s.closed.handleCount, 'handles'],
  };
  const metrics = {};
  for (const [name, [read, limitName]] of Object.entries(definitions)) {
    const values = steady.map(read),
      limit = protocol.thresholds[limitName];
    if (values.some((v) => v === null)) {
      metrics[name] = { status: 'UNAVAILABLE', passed: false };
      continue;
    }
    const delta = median(values.slice(-window)) - median(values.slice(0, window));
    const fittedSlope = slope(values);
    metrics[name] = {
      firstWindowMedian: median(values.slice(0, window)),
      lastWindowMedian: median(values.slice(-window)),
      windowDelta: delta,
      slopePerCycle: fittedSlope,
      limit,
      passed: delta <= limit.windowDelta && fittedSlope <= limit.slopePerCycle,
    };
  }
  return {
    passed: Object.values(metrics).every((m) => m.passed),
    warmupCycles: protocol.warmupCycles,
    measuredCycles: steady.length,
    metrics,
  };
}

export function requiresRssExtension(assessment) {
  const failed = Object.entries(assessment.metrics).filter(([, metric]) => !metric.passed);
  return failed.length === 1 && failed[0][0] === 'processRss';
}
