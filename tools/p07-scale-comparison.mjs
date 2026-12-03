import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const evidence = 'research/lifecycle-architecture-audit-20261110/';
const originalCases = [
  'desktopBootstrap', 'selectedDesktop', 'userTaskLatest',
  'navigationArchiveSearch', 'resourceCatalog', 'info',
];
const readProtocol = evidence + 'p07-read-protocol.json';
const navigationProtocol = evidence + 'p07-navigation-v2-protocol.json';
const protocolHashes = [
  '811f172c370cd6270e33e097660c726adca1e0556742dd991e0b66976403fbcf',
  'a3e171ce0e820dc72d5ce92bfbf38b9b29db2d5de6351816ffd21e389b5c5bf6',
];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const shortPath = (path) => relative(resolve('.'), resolve(path)).replaceAll('\\', '/');
const load = (path) => {
  const bytes = readFileSync(path);
  return { path: shortPath(path), sha256: sha256(bytes), value: JSON.parse(bytes) };
};
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const maximum = (values) => Math.max(...values);
const scenarioKey = (scenario) => `${scenario.seed.axis}:${scenario.seed.size}`;
const byName = (pass, name) => {
  const found = pass.cases.filter((row) => row.name === name);
  assert.equal(found.length, 1, `CASE_COUNT:${name}`);
  return found[0];
};
const option = (args, name, fallback) => {
  const at = args.indexOf(name);
  return at < 0 ? fallback : args[at + 1];
};

function validateRun(run, protocol, withNavigation) {
  assert.equal(run.status, 'passed', 'RUN_NOT_COMPLETED');
  assert.equal(run.settings.smoke, false, 'SMOKE_IS_NOT_FORMAL_MEASUREMENT');
  for (const field of ['axes', 'sizes', 'samples', 'probeSamples', 'warmups', 'burst'])
    assert.deepEqual(run.settings[field], protocol[field], `PROTOCOL_SETTING:${field}`);
  if (withNavigation) assert.equal(run.settings.navigationV2, true, 'MISSING_V2_CASES');
  const keys = protocol.axes.flatMap((axis) => protocol.sizes.map((size) => `${axis}:${size}`));
  assert.deepEqual(run.scenarios.map(scenarioKey), keys, 'SCENARIO_SET_OR_ORDER');
  for (const scenario of run.scenarios) {
    const names = [...originalCases, ...(withNavigation ? ['navigationArchiveSearchV2'] : [])];
    for (const [mode, count] of [['clean', protocol.samples], ['structure', protocol.probeSamples]]) {
      assert.deepEqual(scenario[mode].cases.map((row) => row.name), names, `CASE_SET:${mode}`);
      assert.equal(scenario[mode].burst.length, protocol.burst, `BURST_COUNT:${mode}`);
      for (const name of names) {
        const row = byName(scenario[mode], name);
        assert.equal(row.samplesMs.length, count, `SAMPLE_COUNT:${name}`);
        assert.equal(row.bytes.length, count, `BYTE_SAMPLE_COUNT:${name}`);
        assert.ok(row.samplesMs.every((value) => Number.isFinite(value) && value >= 0), 'INVALID_LATENCY');
        assert.equal(row.p95Ms, percentile(row.samplesMs, 0.95), `P95_DISAGREES_WITH_RAW:${name}`);
        if (mode === 'structure') assert.equal(row.work.samples.length, count, `PROBE_COUNT:${name}`);
      }
    }
  }
}

function summarizeCase(scenario, name) {
  const clean = byName(scenario.clean, name), structure = byName(scenario.structure, name);
  return {
    clean: {
      p95Ms: clean.p95Ms, medianMs: clean.medianMs, maxMs: clean.maxMs,
      samplesMs: clean.samplesMs, bytes: clean.bytes, replyDigest: clean.replyDigest,
      returnedRows: clean.returnedRows,
    },
    structure: {
      replyDigest: structure.replyDigest,
      samples: structure.work.samples.map((sample) => ({
        jsonParses: sample.jsonParses, jsonInputBytes: sample.jsonInputBytes,
        nativeRows: sample.nativeRows, maxNativeBatchRows: sample.maxNativeBatchRows,
        sqlNativeMs: Number(sample.sqlNanoseconds) / 1e6,
        sendToHandlerMs: sample.sendToHandlerMs, promiseQueueMs: sample.promiseQueueMs,
        handlerMs: sample.handlerMs, sqlJsFunctionCalls: sample.sqlJsFunctionCalls,
        sqlMethodCalls: Object.fromEntries(['all', 'get', 'iterate'].map((method) => [method,
          sample.queries.filter((query) => query.method === method).reduce((sum, query) => sum + query.calls, 0)])),
        queryCount: sample.queries.length,
      })),
    },
  };
}

function summarizeBurst(scenario) {
  const clean = scenario.clean.burst.slice(1), observed = scenario.structure.burst.slice(1);
  return {
    cleanInfoWallMs: clean.map((sample) => sample.wallMs),
    cleanInfoMaxWallMs: maximum(clean.map((sample) => sample.wallMs)),
    instrumentedInfoWallMs: observed.map((sample) => sample.wallMs),
    instrumentedSendToHandlerMs: observed.map((sample) => sample.metrics.sendToHandlerMs),
    instrumentedPromiseQueueMs: observed.map((sample) => sample.metrics.promiseQueueMs),
    instrumentedHandlerMs: observed.map((sample) => sample.metrics.handlerMs),
  };
}

export function compareRuns(baseline, candidate, protocol) {
  validateRun(baseline, protocol, false);
  validateRun(candidate, protocol, true);
  const rows = [], bursts = [], navigation = [], seeds = [];
  for (let index = 0; index < baseline.scenarios.length; index++) {
    const before = baseline.scenarios[index], after = candidate.scenarios[index];
    const { databaseBytes: oldBytes, ...oldSeed } = before.seed;
    const { databaseBytes: newBytes, ...newSeed } = after.seed;
    assert.deepEqual(newSeed, oldSeed, `SEED_CHANGED:${scenarioKey(before)}`);
    seeds.push({ axis: before.seed.axis, size: before.seed.size, seedDigest: before.seed.seedDigest,
      baselineDatabaseBytes: oldBytes, candidateDatabaseBytes: newBytes });
    for (const name of originalCases) {
      const oldCase = summarizeCase(before, name), newCase = summarizeCase(after, name);
      const ratio = newCase.clean.p95Ms / oldCase.clean.p95Ms;
      const deltaMs = newCase.clean.p95Ms - oldCase.clean.p95Ms;
      rows.push({ axis: before.seed.axis, size: before.seed.size, name,
        ratio, deltaMs, reductionPercent: (1 - ratio) * 100,
        regressionRequiresExplanation: ratio > 1.2 && deltaMs > 5,
        rawReplyDigestEqual: oldCase.clean.replyDigest === newCase.clean.replyDigest,
        baseline: oldCase, candidate: newCase });
    }
    const v1 = summarizeCase(after, 'navigationArchiveSearch');
    const v2 = summarizeCase(after, 'navigationArchiveSearchV2');
    navigation.push({ axis: after.seed.axis, size: after.seed.size,
      ratio: v2.clean.p95Ms / v1.clean.p95Ms, v1, v2 });
    bursts.push({ axis: before.seed.axis, size: before.seed.size,
      baseline: summarizeBurst(before), candidate: summarizeBurst(after) });
  }
  const localHistory = rows.filter((row) => row.axis === 'local-history' &&
    [1000, 10000].includes(row.size) && row.name === 'userTaskLatest')
    .map((row) => ({ axis: row.axis, size: row.size, ratio: row.ratio,
      baselineP95Ms: row.baseline.clean.p95Ms, candidateP95Ms: row.candidate.clean.p95Ms,
      requiredMaximumRatio: 0.6, passed: row.ratio <= 0.6 }));
  const nav = navigation.find((row) => row.axis === 'archive-growth' && row.size === 10000);
  const navigationGoal = { ratio: nav.ratio, v1P95Ms: nav.v1.clean.p95Ms,
    v2P95Ms: nav.v2.clean.p95Ms, requiredMaximumRatio: 0.5, passed: nav.ratio <= 0.5 };
  const regressions = rows.filter((row) => row.regressionRequiresExplanation)
    .map(({ axis, size, name, ratio, deltaMs }) => ({ axis, size, name, ratio, deltaMs }));
  const numericStatus = localHistory.every((row) => row.passed) && navigationGoal.passed
    ? 'FROZEN_LATENCY_GOALS_MET' : 'FROZEN_LATENCY_GOALS_NOT_MET';
  const runtimeHeaderMatches = ['node', 'platform', 'arch'].every((key) =>
    baseline.machine[key] === candidate.machine[key]);
  return {
    status: runtimeHeaderMatches ? numericStatus : 'UNQUALIFIED_RUNTIME_MISMATCH',
    numericStatus, runtimeHeaderMatches,
    goals: { localHistory, navigation: navigationGoal, regressionRule: 'ratio > 1.2 AND absolute increase > 5 ms' },
    regressions, seeds, rows, navigation, bursts,
  };
}

/** Header equality alone cannot prove which executable actually launched the Worker. */
export function qualifyRuntime(baseline, candidate, window, baselineIdentity, candidateIdentity) {
  const reasons = [];
  const require = (condition, reason) => { if (!condition) reasons.push(reason); };
  for (const field of ['node', 'platform', 'arch', 'cpu', 'cpuCount', 'totalMemoryBytes'])
    require(baseline.machine[field] === candidate.machine[field], `MACHINE_MISMATCH:${field}`);
  require(baseline.machine.node === baselineIdentity.node, 'BASELINE_HEADER_IDENTITY_MISMATCH');
  require(candidate.machine.node === candidateIdentity.node, 'CANDIDATE_HEADER_IDENTITY_MISMATCH');
  const actual = window?.execution?.actual;
  require(Boolean(actual), 'ACTUAL_EXECUTABLE_AUDIT_MISSING');
  if (actual) {
    for (const [name, identity] of [['baseline', baselineIdentity], ['candidate', candidateIdentity]]) {
      require(resolve(actual.path) === resolve(identity.executable.path), `EXECUTABLE_PATH_MISMATCH:${name}`);
      require(actual.version === identity.node, `EXECUTABLE_VERSION_MISMATCH:${name}`);
      require(actual.sha256 === identity.executable.sha256, `EXECUTABLE_SHA_MISMATCH:${name}`);
      require(actual.bytes === identity.executable.bytes, `EXECUTABLE_BYTES_MISMATCH:${name}`);
      const expectedSha = sha256(readFileSync(identity.executable.path));
      require(actual.sha256 === expectedSha, `EXECUTABLE_CURRENT_BYTES_MISMATCH:${name}`);
    }
  }
  return { qualified: reasons.length === 0,
    status: reasons.length ? 'UNQUALIFIED_RUNTIME_EVIDENCE' : 'SAME_RUNTIME_EXECUTABLE_VERIFIED',
    reasons, actual: actual ?? null, baseline: baselineIdentity.executable,
    candidate: candidateIdentity.executable };
}

async function main(args) {
  const baseline = load(option(args, '--baseline', evidence + 'p07-scale-baseline.json'));
  const candidate = load(option(args, '--candidate', evidence + 'p07-scale-delivered.json'));
  const protocols = [readProtocol, navigationProtocol].map(load);
  protocols.forEach((protocol, index) => assert.equal(protocol.sha256, protocolHashes[index], 'FROZEN_PROTOCOL_DRIFT'));
  const result = compareRuns(baseline.value, candidate.value, protocols[0].value);
  const baselineIdentity = load(option(args, '--baseline-identity', evidence + 'p01-p04-verified-identity.json'));
  const candidateIdentity = load(option(args, '--candidate-identity', evidence + 'p05-p08-core-verified-identity.json'));
  const windowPath = option(args, '--runtime-window', undefined);
  const window = windowPath ? load(windowPath) : undefined;
  const runtimeQualification = qualifyRuntime(baseline.value, candidate.value, window?.value,
    baselineIdentity.value, candidateIdentity.value);
  if (window) {
    if (!window.value.output || shortPath(window.value.output) !== candidate.path) {
      runtimeQualification.qualified = false;
      runtimeQualification.status = 'UNQUALIFIED_RUNTIME_EVIDENCE';
      runtimeQualification.reasons.push('WINDOW_RAW_OUTPUT_NOT_BOUND');
    }
    for (const identity of [baselineIdentity, candidateIdentity])
      if (!window.value.identities?.some((entry) => entry.path === identity.path && entry.sha256 === identity.sha256)) {
        runtimeQualification.qualified = false;
        runtimeQualification.status = 'UNQUALIFIED_RUNTIME_EVIDENCE';
        runtimeQualification.reasons.push(`WINDOW_IDENTITY_NOT_BOUND:${identity.path}`);
      }
  }
  const report = {
    format: 1, recordedAt: new Date().toISOString(),
    purpose: 'Mechanical comparison against the original frozen P07 goals; raw runs remain unchanged.',
    inputs: [baseline, candidate, ...protocols, baselineIdentity, candidateIdentity, ...(window ? [window] : [])]
      .map(({ value: _value, ...identity }) => identity),
    tool: { path: 'tools/p07-scale-comparison.mjs', sha256: sha256(readFileSync(fileURLToPath(import.meta.url))) },
    machine: { baseline: baseline.value.machine, candidate: candidate.value.machine,
      exactMatch: JSON.stringify(baseline.value.machine) === JSON.stringify(candidate.value.machine) },
    ...result,
    runtimeQualification,
    status: runtimeQualification.qualified ? result.status : 'UNQUALIFIED_RUNTIME_EVIDENCE',
    authority: {
      status: 'NOT_ESTABLISHED_BY_LATENCY_PROBE',
      explanation: 'Probe assertions check selected counts, pages and spent budget. Complete ledgers, UNKNOWN, late-result and cursor semantics require same-database frozen-engine/source tests and the final software gate.',
      digestNote: 'Both raw reply digests are retained. Runtime identity fields in user/selected reads may vary between independent seeded actors; a digest difference is not silently normalized or treated as semantic equivalence.',
    },
    structure: {
      status: 'RAW_OBSERVATIONS_RETAINED_NO_SOURCE_CALL_INFERENCE',
      explanation: 'JSON.parse counts are decoded values. Native rows are returned rows, including aggregate rows, not SQLite scanned rows. SQL method call counts are not source Store.get/list call counts. The probe merges identical SQL across bindings and retains the first bindings, so calls cannot be attributed to every record kind from that field alone.',
      raw: 'Each raw scenario.structure.after.plans retains SQL, actual EXPLAIN and any planError; each work.samples entry retains full queries, timings and bindings.',
    },
    limits: [
      'All six original cases on both axes and all three sizes are reported; v2 is additive.',
      'The 35 clean samples and 3 instrumented structural samples are separate observations; checkpoints are not pooled.',
      'Exact full-history budget/membership work and substring COUNT/native sorting may remain O(history/metadata).',
      'Build/source identity and complete semantic acceptance are separate evidence; this file is not P09 certification.',
      'Raw report status passed means measurement completed, not that the frozen performance goals passed.',
    ],
  };
  const output = option(args, '--output', undefined);
  if (output) {
    assert.ok(!existsSync(output), `REFUSE_TO_REWRITE_EXISTING_REPORT:${output}`);
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(output ? { output: shortPath(output), status: report.status,
    numericStatus: report.numericStatus, runtimeQualification,
    goals: report.goals, regressions: report.regressions } : report, null, 2));
  if (!runtimeQualification.qualified) process.exitCode = 2;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
