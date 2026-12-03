import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPATIBILITY_SOURCES,
  compatibilityDependencies,
} from '../tests/fixtures/compatibility-application.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const output = join(root, 'research/lifecycle-architecture-audit-20261110');
const reportPath = join(output, 'compat-final.json');
const specs = [
  'tests/storage-application-compatibility.test.ts',
  'tests/storage-upgrade-restore.test.ts',
  'tests/storage.test.ts',
  'tests/net-operations.test.ts',
  'tests/desktop-read-model.test.ts',
];
const recordOnly = process.argv.includes('--record-only');
if (!recordOnly) {
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/vitest/vitest.mjs'),
      'run',
      ...specs,
      '--maxWorkers=1',
      '--reporter=verbose',
      '--reporter=json',
      `--outputFile=${reportPath}`,
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  writeFileSync(join(output, 'compat-final.log'), (result.stdout ?? '') + (result.stderr ?? ''));
  if (result.error) throw result.error;
}
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const hashFile = (path) => {
  const absolute = resolve(root, path);
  return {
    path: relative(root, absolute).replaceAll('\\', '/'),
    bytes: statSync(absolute).size,
    sha256: createHash('sha256').update(readFileSync(absolute)).digest('hex'),
  };
};
const schema = (bytes) => Number(/const SCHEMA_VERSION = (\d+);/.exec(bytes)?.[1]) || null;
const research = execFileSync('rg', ['--files', '--no-ignore', 'research', '-g', 'store.ts'], {
  cwd: root,
  encoding: 'utf8',
})
  .trim()
  .split(/\r?\n/)
  .map((file) => ({
    ...hashFile(file),
    schema: schema(readFileSync(file, 'utf8')),
  }));
const commits = execFileSync(
  'git',
  ['log', '--all', '--format=%H', '--', 'packages/storage/src/store.ts'],
  {
    cwd: root,
    encoding: 'utf8',
  },
)
  .trim()
  .split(/\r?\n/)
  .filter(Boolean)
  .map((commit) => {
    const bytes = execFileSync('git', ['show', `${commit}:packages/storage/src/store.ts`], {
      cwd: root,
    });
    return {
      commit,
      schema: schema(bytes.toString('utf8')),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
const inventory = {
  recordedAt: new Date().toISOString(),
  commands: [
    'rg --files --no-ignore research -g store.ts',
    'git log --all --format=%H -- packages/storage/src/store.ts',
  ],
  research,
  commits,
  missingHistoricalApplicationSources: [4],
  boundary:
    'No independent schema4 implementation in the inspected research archives or complete local Git Store history. Current-schema constructed rows/version changes are not historical application evidence.',
};
writeFileSync(
  join(output, 'compat-source-inventory.json'),
  JSON.stringify(inventory, null, 2) + '\n',
);
const sources = COMPATIBILITY_SOURCES.map((source) => ({
  ...source,
  provenance: hashFile(join(output, `compat-provenance-schema${source.version}.json`)),
  checks: [
    'actual frozen Engine creates task/run/model/receipt/event/artifact data',
    'upgrade to schema6 and reopen without authoritative row rewrites',
    'format1 backup restored through current public restore and original task continues',
    'released unresolved model identity becomes UNKNOWN without reissue; budget remains charged as unknown',
    'post-version-publication migration fault rolls back and old application reopens',
    'old application rejects schema6; already-open valid-lease old Engine/Store cannot write through SQL version fence',
    'untouched pre-upgrade backup opens in its original application and accepts new input',
  ],
}));
const files = [
  'packages/storage/src/backup-restore.ts',
  'packages/storage/src/store.ts',
  'packages/storage/src/artifacts.ts',
  'packages/storage/src/writer-version.ts',
  'packages/storage/src/maintenance.ts',
  'packages/storage/src/file-digest.ts',
  'packages/kernel/src/engine.ts',
  'packages/kernel/src/net-operations.ts',
  'packages/contracts/src/index.ts',
  'packages/providers/src/billing.ts',
  'tests/fixtures/compatibility-application.ts',
  'tests/fixtures/compatibility-application-data.ts',
  'tests/fixtures/storage-upgrade-schema1.ts',
  ...specs,
  'tools/verify-application-compatibility.mjs',
];
const result = {
  recordedAt: new Date().toISOString(),
  status: report.numFailedTests === 0 && report.numFailedTestSuites === 0 ? 'PASSED' : 'FAILED',
  command: recordOnly
    ? 'node tools/verify-application-compatibility.mjs --record-only'
    : 'node tools/verify-application-compatibility.mjs',
  testCommand: `node node_modules/vitest/vitest.mjs run ${specs.join(' ')} --maxWorkers=1 --reporter=verbose --reporter=json --outputFile=research/lifecycle-architecture-audit-20261110/compat-final.json`,
  tests: {
    files: report.testResults.length,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
  },
  targetSchema: 6,
  sources,
  current: [
    'schema6 full application format2 backup, offline restore and original task continuation',
  ],
  network: [
    'frozen schema5 NetOperationAuthority RELEASED identity -> format1 backup -> restore6 -> UNKNOWN without reissue',
  ],
  format2: [
    'persisted databaseSha256 required',
    'valid SQLite database content changes reject',
    'format1 remains readable without claiming its absent historical checksum',
  ],
  limitations: [
    'Schema4 lacks independent historical implementation; no full-application compatibility claim for that version.',
    'Deterministic offline task workload created by real old Engine APIs, not real historical user data or paid-provider/whole-UI certification.',
    'Unmodified frozen sources reconstructed with recorded current Node/TypeScript/locked dependencies, not archived binaries or proof every historical dependency version works.',
    'Backup formats have no source authentication/signature; format1 has no persisted database checksum.',
    'Rollback requires an untouched pre-upgrade backup and discards writes made only after upgrade; no in-place downgrade.',
    'No power-loss certification. Windows directory fsync limitation remains. Filesystem publication and SQLite are not one atomic transaction.',
    'Legacy artifact producers do not know current cooperative pins; stop the old application before offline maintenance. SQL writer fencing prevents old application record publication, not arbitrary raw SQL administration or old artifact writes.',
  ],
  files: files.map(hashFile),
  dependencies: compatibilityDependencies(),
  logs: ['compat-final.log', 'compat-final.json', 'compat-source-inventory.json'],
};
writeFileSync(join(output, 'compat-result.json'), JSON.stringify(result, null, 2) + '\n');
process.stdout.write(
  JSON.stringify({
    status: result.status,
    tests: result.tests,
    result: 'research/lifecycle-architecture-audit-20261110/compat-result.json',
  }) + '\n',
);
process.exitCode = result.status === 'PASSED' ? 0 : 1;
