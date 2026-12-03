import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const output = join(root, 'research/lifecycle-architecture-audit-20261110');
const specs = ['tests/retention-evaluation.test.ts', 'tests/retention-metadata.test.ts'];
const reportPath = join(output, 'retention-evaluation-final.json');
const command = [
  'node_modules/vitest/vitest.mjs',
  'run',
  ...specs,
  '--maxWorkers=1',
  '--reporter=verbose',
  '--reporter=json',
  `--outputFile=${reportPath}`,
];
const execution = spawnSync(process.execPath, command, {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024,
});
writeFileSync(
  join(output, 'retention-evaluation-final.log'),
  (execution.stdout ?? '') + (execution.stderr ?? ''),
);
if (execution.error) throw execution.error;
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const inventoryPath = join(output, 'retention-execution-write-inventory.json');
const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
const domain = (value) =>
  /^(evaluation-|memory-evaluation-|runtime-experiment$|role-calibration$)/.test(value);
const rows = inventory.rows.filter((row) =>
  row.values?.some((value) => domain(value) || /^(Evaluation|OfflineEvaluation)/.test(value)),
);
const hash = (path) => ({
  path: relative(root, path).replaceAll('\\', '/'),
  bytes: statSync(path).size,
  sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
});
const files = [
  ...new Set([
    ...readdirSync(join(root, 'packages/kernel/src'))
      .filter((name) => name.startsWith('retention-execution-evaluation'))
      .map((name) => `packages/kernel/src/${name}`),
    'packages/kernel/src/retention-metadata.ts',
    'packages/kernel/src/artifact-retention.ts',
    'packages/kernel/src/artifact-retention-policy.ts',
    'packages/kernel/src/retention-execution.ts',
    ...rows.map((row) => row.file),
    ...specs,
    'tools/verify-retention-evaluation.mjs',
    'packages/storage/src/store.ts',
    'packages/storage/src/desktop-read-model.ts',
  ]),
].map((file) => hash(join(root, file)));
const result = {
  recordedAt: new Date().toISOString(),
  status: execution.status === 0 ? 'PASSED' : 'FAILED',
  command: `node tools/verify-retention-evaluation.mjs`,
  tests: {
    files: report.testResults.length,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
  },
  writers: {
    inventory: hash(inventoryPath),
    recordKinds: inventory.kinds.filter(domain),
    events: inventory.events.filter((value) => /^(Evaluation|OfflineEvaluation)/.test(value)),
    rows,
  },
  metadata: {
    keys: [
      'writer-owner',
      'desktop-read-model-version',
      'desktop-navigation-revision',
      'desktop-configuration-revision',
      'memory-catalog-revision',
    ],
    writers: ['packages/storage/src/store.ts', 'packages/storage/src/desktop-read-model.ts'],
    noArtifactReferences: true,
  },
  semantics: {
    retained: [
      'actual content-addressed checkpoint/report/grade/calibration record identities',
      'explicit nested evaluation formats',
      'portable snapshot records and events dispatched by their original owners',
      'receipt operation/job links resolved against inline historical context before current DB',
    ],
    digests: [
      'build.files[].hash',
      'role modelKey/toolsHash/surfaceHash/capabilityHash',
      'execution environmentHash/controlHash/image identities',
      'EVIDENCE_BOUND exposure content identity; originals are retained by the source context',
    ],
    unknown:
      'Unknown format/version/field/record/event remains blocked. An evaluation snapshot never emits a live unsettled blocker by itself.',
  },
  files,
  logs: ['retention-evaluation-final.log', 'retention-evaluation-final.json'],
};
writeFileSync(
  join(output, 'retention-evaluation-result.json'),
  JSON.stringify(result, null, 2) + '\n',
);
process.stdout.write(JSON.stringify({ status: result.status, tests: result.tests }) + '\n');
process.exitCode = execution.status === 0 ? 0 : 1;
