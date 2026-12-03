import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { analyzeModule } from '../scripts/check-architecture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'research/lifecycle-architecture-audit-20261110');
const report = join(output, 'team-vitest.json');
const specs = [
  'team-orchestration',
  'cluster-kernel',
  'ultra-resources-kernel',
  'approval-kernel',
].map((name) => `tests/${name}.test.ts`);
const run = spawnSync(
  process.execPath,
  [
    join(root, 'node_modules/vitest/vitest.mjs'),
    'run',
    ...specs,
    '--reporter=json',
    `--outputFile=${report}`,
  ],
  { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
);
writeFileSync(join(output, 'team-focused.log'), (run.stdout ?? '') + (run.stderr ?? ''));
const tests = run.status === 0 ? JSON.parse(readFileSync(report, 'utf8')) : null;
const modules = [
  'cluster-state',
  'cluster-types',
  'cluster-invariants',
  'cluster-records',
  'cluster-read',
  'cluster-control',
  'cluster-lifecycle',
  'cluster-actions',
  'cluster-dispatch',
  'cluster-turn-context',
  'cluster-turn-admission',
  'cluster-observation',
  'cluster-tool-control',
  'cluster-work-tools',
].map((name) => `packages/kernel/src/${name}.ts`);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const baseline = JSON.parse(readFileSync(join(output, 'team-baseline.json'), 'utf8'));
const frozen = readFileSync(join(output, 'team-baseline/cluster-state.ts.txt'));
if (hash(frozen) !== baseline.sha256) throw new Error('Frozen dirty team baseline hash changed');
const result = {
  recordedAt: new Date().toISOString(),
  status: run.status === 0 ? 'PASSED' : 'FAILED',
  command: 'node tools/verify-team-orchestration.mjs',
  runtime: { node: process.version, platform: process.platform, arch: process.arch },
  tests: tests && {
    files: tests.testResults.length,
    passed: tests.numPassedTests,
    failed: tests.numFailedTests,
  },
  scope:
    'Source team orchestration dispatch/admission/observation/tool rules; integrated build, worker RPC and full suite are verified separately by root. No live model or provider calls.',
  baseline: {
    manifest: 'team-baseline.json',
    frozenSource: 'team-baseline/cluster-state.ts.txt',
    sha256: baseline.sha256,
    lines: baseline.lines,
  },
  modules: modules.map((path) => {
    const source = readFileSync(join(root, path), 'utf8');
    const metrics = analyzeModule(source, path);
    return { path, sha256: hash(source), lines: metrics.lines, maxFunction: metrics.maxFunction };
  }),
  files: [...specs, 'tools/verify-team-orchestration.mjs'].map((path) => ({
    path,
    sha256: hash(readFileSync(join(root, path))),
  })),
  logs: ['team-focused.log', 'team-vitest.json'],
};
writeFileSync(join(output, 'team-result.json'), JSON.stringify(result, null, 2) + '\n');
process.stdout.write(JSON.stringify({ status: result.status, tests: result.tests }) + '\n');
process.exitCode = run.status === 0 ? 0 : 1;
