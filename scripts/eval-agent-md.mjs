import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AGENT_MD_PACKET_BYTES,
  AgentMdMode,
  AgentMdRole,
} from '../dist/packages/contracts/src/agent-md.js';
import { parseAgentMd } from '../dist/packages/kernel/src/agent-md-parser.js';
import {
  selectAgentMd,
  agentMdPacket,
  projectedAgentMdManifest,
} from '../dist/packages/kernel/src/agent-md-context.js';
import { observedSignals } from '../dist/packages/kernel/src/agent-md-signals.js';

const string = { type: 'string' };
const { values: flags } = parseArgs({
  options: {
    baseline: { ...string, default: 'previous' },
    cards: string,
    out: string,
    'data-dir': string,
    models: string,
    id: string,
    'calls-per-task': string,
    'elapsed-ms': string,
    'execution-module': string,
    run: { type: 'boolean' },
    'prepare-only': { type: 'boolean' },
  },
});
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const dir = 'evals/agent-md/';
const intro = read('packages/kernel/agent-defaults/AGENTS.md').trimEnd();
const builtin = read('dist/packages/kernel/agent-defaults/Horae-AgentMD.md');
assert(builtin.startsWith(intro), 'Rebuild to refresh the factory manual before evaluating');
const source =
  flags.baseline === 'previous'
    ? dir + 'baseline.md'
    : flags.baseline === 'zh'
      ? dir + 'zh.md'
      : resolve(flags.baseline);
const previous = read(source).trimEnd() + builtin.slice(intro.length);
const personal = read(dir + 'personal.md');
const current = { builtin: previous, personal };
const candidate = { builtin, personal };
const cards = JSON.parse(read(flags.cards ? resolve(flags.cards) : dir + 'quality.json'));
if (flags.out) {
  assert(!existsSync(resolve(flags.out)), 'Choose a new --out path');
  accessSync(dirname(resolve(flags.out)), constants.W_OK);
}

function cases() {
  const scenarios = [];
  for (const mode of AgentMdMode.options)
    for (const role of AgentMdRole.options)
      for (const tools of [
        [],
        ['workspace.edit'],
        ['knowledge.read'],
        ['workspace.edit', 'knowledge.read'],
      ]) {
        const direct = ['main', 'commander'].includes(role);
        const scoped = direct || role === 'worker';
        scenarios.push({
          id: [mode, role, ...tools].join('/'),
          frame: { mode, role, tools, question: 'Hello' },
          expect: {
            ...Object.fromEntries(
              AgentMdMode.options.map((m) => ['builtin#mode-' + m, scoped && m === mode]),
            ),
            'builtin#core': true,
            'personal#reply': direct,
            'personal#units': direct && mode === 'research',
            'builtin#edit': false,
            'builtin#check-sources': false,
            'builtin#verification': false,
          },
        });
      }
  const edit = { name: 'workspace.edit', status: 'OK', revision: 'r1', nextRevision: 'r2' };
  const run = { name: 'workspace.run', status: 'OK', revision: 'r2', key: 'test', exitCode: 0 };
  const fail = { ...run, exitCode: 1 };
  function scenario(
    id,
    mode,
    question,
    expect,
    facts = {},
    tools = ['workspace.edit', 'workspace.run', 'knowledge.read'],
  ) {
    const signals = observedSignals({ observations: [], revision: 'r2', tools, ...facts });
    scenarios.push({
      id,
      frame: { mode, role: 'main', tools, question, signals },
      expect: Object.fromEntries(
        Object.entries(expect).map(([key, value]) => ['builtin#' + key, value]),
      ),
    });
  }
  scenario('inspect', 'coding', '只解释这个错误，不修改代码。', {
    'inspect-only': true,
    edit: false,
  });
  scenario('repair', 'coding', '修复这个错误并检查。', { edit: true, 'inspect-only': false });
  scenario('no-edit-grant', 'coding', 'Fix this issue', { edit: false }, {}, []);
  scenario('polish', 'research', '只润色摘要，保留原有数字。', {
    'check-sources': false,
    'inspect-only': true,
  });
  scenario('verify', 'research', '核对摘要中提升 2% 的原文与条件。', { 'check-sources': true });
  scenario('no-source-grant', 'research', 'Verify a claim', { 'check-sources': false }, {}, []);
  scenario(
    'after-edit',
    'coding',
    'Continue',
    { 'verify-change': true, 'check-scope': false },
    { observations: [edit] },
  );
  scenario(
    'obsolete-check',
    'coding',
    'Continue',
    { 'verify-change': true, 'check-scope': false },
    { observations: [{ ...run, revision: 'r1' }, edit] },
  );
  scenario(
    'after-check',
    'coding',
    'Continue',
    { 'verify-change': false, 'check-scope': true },
    { observations: [edit, run] },
  );
  scenario(
    'blocked',
    'coding',
    'Continue',
    { 'check-blocked': true, 'check-failed': false },
    { observations: [edit, { ...run, status: 'ENVIRONMENT_UNAVAILABLE' }] },
  );
  scenario(
    'single-failure',
    'coding',
    'Continue',
    { 'check-failed': true, 'repeat-failure': false },
    { observations: [edit, fail] },
  );
  scenario(
    'same-failure',
    'coding',
    'Continue',
    { 'check-failed': true, 'repeat-failure': true, 'peer-check': true },
    { observations: [edit, fail, fail], peerAvailable: true },
  );
  scenario(
    'different-failure',
    'coding',
    'Continue',
    { 'repeat-failure': false, 'peer-check': false },
    { observations: [fail, { ...fail, key: 'other' }], peerAvailable: true },
  );
  scenario(
    'stale',
    'research',
    'Continue',
    { 'research-stale': true, 'research-conflict': false },
    { research: { freshness: 'STALE', claimReview: { conflicts: 1 } } },
  );
  scenario(
    'conflict',
    'research',
    'Continue',
    { 'research-conflict': true, 'research-unsupported': false, 'peer-check': false },
    { research: { freshness: 'CURRENT', claimReview: { conflicts: 1 } } },
  );
  scenario(
    'unsupported',
    'research',
    'Continue',
    { 'research-unsupported': true },
    { research: { freshness: 'CURRENT', claimReview: { limited: 1 } } },
  );
  scenario('resume', 'general', 'Continue', { resume: true }, { resumed: true });
  scenario('reference', 'coding', '@agentmd(builtin#verification)', { verification: true });
  return scenarios;
}

function probe(sources, scenarios) {
  const raw = new Map(),
    rules = [];
  const refs = Object.entries(sources).map(([origin, text]) => {
    const doc = parseAgentMd(text);
    raw.set(doc.hash, doc.bytes);
    rules.push([...doc.sections.values()].map((s) => s.rule));
    return { origin, hash: doc.hash, name: origin === 'builtin' ? 'Horae AGENTS.md' : 'Personal' };
  });
  const artifacts = { read: (hash) => raw.get(hash) };
  const failures = [],
    sizes = [];
  for (const { id, frame, expect } of scenarios) {
    const surface = selectAgentMd(refs, artifacts, { ...frame, paths: [] });
    const packet = agentMdPacket(surface);
    const manifest = projectedAgentMdManifest(surface, packet);
    const ids = new Set(manifest.loaded.map((s) => s.origin + '#' + s.id));
    assert(manifest.packetBytes > 0 && manifest.packetBytes <= AGENT_MD_PACKET_BYTES, id);
    sizes.push(manifest.packetBytes);
    const mismatch = Object.keys(expect).filter((k) => ids.has(k) !== expect[k]);
    if (mismatch.length) failures.push({ id, mismatch });
  }
  return {
    rules,
    report: {
      refs,
      cases: scenarios.length,
      passed: scenarios.length - failures.length,
      failures,
      maxPacketBytes: Math.max(...sizes),
      meanPacketBytes: Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length),
    },
  };
}

function required(name) {
  const value = flags[name]?.trim();
  assert(value, 'Supply --' + name);
  return value;
}
async function pilot() {
  const run = flags.run === true;
  assert(!(run && flags['prepare-only']), 'Choose --run or --prepare-only');
  const dataDir = resolve(required('data-dir'));
  assert(statSync(dataDir).isDirectory(), 'Provision a dedicated evaluation data directory first');
  const id = required('id');
  const models = required('models')
    .split(',')
    .map((x) => x.trim());
  assert(
    models.every(Boolean) && new Set(models).size === models.length,
    'Use distinct model entry IDs',
  );
  const callsPerTask = Number(required('calls-per-task'));
  const elapsedMs = Number(required('elapsed-ms'));
  assert(Number.isSafeInteger(callsPerTask) && callsPerTask > 0 && callsPerTask <= 200);
  assert(Number.isSafeInteger(elapsedMs) && elapsedMs > 0);
  const adapter = run
    ? await import(pathToFileURL(resolve(required('execution-module'))).href)
    : undefined;
  if (run) assert.equal(typeof adapter.executionOptions, 'function');
  const { runEvaluationProtocol } =
    await import('../dist/packages/kernel/src/evaluation-protocol.js');
  const { prepareManualSuite } =
    await import('../dist/packages/control/src/evaluation-manual-suite.js');
  const { runTaskSuite } = await import('../dist/packages/control/src/evaluation-task-suite.js');
  const { KernelClient } = await import('../dist/packages/kernel/src/index.js');
  const selector = ['previous', 'zh'].includes(flags.baseline) ? flags.baseline : source;
  const args = [fileURLToPath(import.meta.url), '--baseline', selector];
  if (flags.cards) args.push('--cards', resolve(flags.cards));
  const protocol = await runEvaluationProtocol(dataDir, {
    cwd: root,
    checks: [{ name: 'suite-preflight', command: process.execPath, args }],
  });
  assert.equal(protocol.record.checks[0].exitCode, 0, 'Preflight failed');
  const results = [];
  for (const [index, modelEntryId] of models.entries()) {
    const suite = prepareManualSuite(dataDir, cards, {
      id: id + '-' + (index + 1),
      modelEntryId,
      current,
      candidate,
      protocolHash: protocol.hash,
      callsPerTask,
      elapsedMs,
      deadline: Date.now() + elapsedMs * cards.length * 2,
    });
    const result = {
      experimentId: suite.experimentId,
      packHash: suite.packHash,
      modelEntryId,
      trials: suite.tasks.length,
      maxCalls: suite.tasks.length * callsPerTask,
    };
    results.push(result);
    if (!run) continue;
    const client = await KernelClient.open(dataDir);
    try {
      const trials = await runTaskSuite(
        client,
        dataDir,
        suite,
        await adapter.executionOptions({ modelEntryId }),
      );
      if (!trials.result) {
        result.pending = trials.pending;
        process.exitCode = 2;
        break;
      }
      const { report } = trials.result;
      result.comparison = report.agentMdComparison;
      result.reportHash = trials.result.hash;
      result.pairedDifference = report.meanQualityDifference;
      result.pairedInterval = {
        method: report.interval,
        lower95: report.lower95,
        upper95: report.upper95,
      };
      result.coverage = report.coverage;
      result.protocolVerified = report.protocolVerified;
      result.reviewReasons = report.reasonCodes;
      result.criticalRegressions = report.criticalRegressions;
    } finally {
      await client.close();
    }
  }
  return results;
}

const scenarios = cases();
const a = probe(current, scenarios),
  b = probe(candidate, scenarios);
assert.notDeepEqual(a.report.refs, b.report.refs, 'The two originals must differ');
if (flags.baseline === 'zh')
  assert.deepEqual(a.rules, b.rules, 'Language comparison requires identical routing metadata');
const report = {
  scope: 'Selector assertions only. No model quality inference.',
  baseline: a.report,
  candidate: b.report,
  qualityCards: cards.length,
};
if (b.report.failures.length || (flags.baseline === 'zh' && a.report.failures.length))
  process.exitCode = 1;
else if (flags.run || flags['prepare-only']) {
  report.scope = flags.run
    ? 'Paired AgentMD pilot, reported separately per model'
    : 'Prepared model trials without provider calls';
  report.pilots = await pilot();
} else report.providerCalls = 0;
const json = JSON.stringify(report, null, 2) + '\n';
if (flags.out) writeFileSync(resolve(flags.out), json, { flag: 'wx' });
process.stdout.write(json);
