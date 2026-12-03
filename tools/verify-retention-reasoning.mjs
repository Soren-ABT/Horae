import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const output = join(root, 'research/lifecycle-architecture-audit-20261110');
const specs = [
  'tests/retention-reasoning.test.ts',
  'tests/reasoning-kernel.test.ts',
  'tests/reasoning-auto-kernel.test.ts',
  'tests/reasoning-stages-kernel.test.ts',
  'tests/reasoning-scope.test.ts',
  'tests/reasoning-ultra-engine.test.ts',
  'tests/retention-evaluation.test.ts',
  'tests/retention-metadata.test.ts',
];
const reportPath = join(output, 'retention-reasoning-final.json');
if (!process.argv.includes('--record-only')) {
  const run = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      ...specs,
      '--maxWorkers=1',
      '--reporter=verbose',
      '--reporter=json',
      `--outputFile=${reportPath}`,
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 },
  );
  writeFileSync(
    join(output, 'retention-reasoning-final.log'),
    (run.stdout ?? '') + (run.stderr ?? ''),
  );
  if (run.error) throw run.error;
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const hash = (path) => ({
  path: relative(root, path).replaceAll('\\', '/'),
  bytes: statSync(path).size,
  sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
});
const files = [
  ...readdirSync(join(root, 'packages/kernel/src'))
    .filter((name) => name.startsWith('retention-reasoning'))
    .map((name) => `packages/kernel/src/${name}`),
  'packages/kernel/src/reasoning-state.ts',
  'packages/kernel/src/reasoning-auto.ts',
  'packages/kernel/src/reasoning-stages.ts',
  'packages/kernel/src/scoped-reasoning-turns.ts',
  'packages/contracts/src/reasoning-assist.ts',
  'packages/kernel/src/engine.ts',
  'packages/kernel/src/retention-commit.ts',
  'packages/kernel/src/retention-user-policy.ts',
  'tests/fixtures/retention-scoped-reasoning.ts',
  'tests/helpers/backend-branches.ts',
  ...specs,
  'tools/verify-retention-reasoning.mjs',
];
const result = {
  recordedAt: new Date().toISOString(),
  status: report.numFailedTests === 0 && report.numFailedTestSuites === 0 ? 'PASSED' : 'FAILED',
  command: `node tools/verify-retention-reasoning.mjs${process.argv.includes('--record-only') ? ' --record-only' : ''}`,
  tests: {
    files: report.testResults.length,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
  },
  recordKinds: [
    'reasoning-work-unit',
    'reasoning-current',
    'reasoning-execution-plan',
    'reasoning-stage',
    'reasoning-check',
    'reasoning-handoff',
    'reasoning-adoption',
    'reasoning-policy',
    'reasoning-auto-trigger',
    'reasoning-auto-advisory',
    'reasoning-auto-run',
    'reasoning-auto-evidence',
    'reasoning-yield',
    'reasoning-consumed',
  ],
  artifactFormats: [
    'reasoning-config',
    'reasoning-report',
    'reasoning-check',
    'reasoning-handoff',
    'reasoning-adoption',
    'reasoning-disposition',
    'reasoning-auto-trigger',
    'reasoning-policy',
    'reasoning-execution-config',
    'user-context:SCOPED_REASONING',
  ],
  semantics: {
    addresses: [
      'immutable config, report, check, handoff/adoption/disposition and stage artifacts',
      'every sequential candidate/critique/synthesis original',
      'auto-trigger sourceArtifactHashes',
      'actual scoped reasoning/advisory packet references',
      'root record snapshot embedded in immutable reasoning config',
    ],
    digests: [
      'requestHash',
      'bindingHash',
      'normalizedProposalHash',
      'evidenceKey',
      'evidenceFingerprint',
      'slotHash',
      'consumer.premiseVersion',
      'context promptHash/contentHash',
    ],
    events:
      'Direct appendEvent payloads and exact six-field task commit envelopes are validated separately.',
    guarantees:
      'Read-only policy; no admission/model release/transaction/receipt/authority/recovery behavior changed. READY dry-run is not deletion authority.',
  },
  files: files.map((file) => hash(join(root, file))),
  logs: [
    'retention-reasoning-final.log',
    'retention-reasoning-final.json',
    'retention-reasoning-types-final.log',
  ],
};
writeFileSync(
  join(output, 'retention-reasoning-result.json'),
  JSON.stringify(result, null, 2) + '\n',
);
process.stdout.write(JSON.stringify({ status: result.status, tests: result.tests }) + '\n');
process.exitCode = result.status === 'PASSED' ? 0 : 1;
