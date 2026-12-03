import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSchema1, SCHEMA1_SOURCE } from '../tests/fixtures/storage-upgrade-schema1.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const output = join(root, 'research/lifecycle-architecture-audit-20261110');
const targetSchema = Number(/const SCHEMA_VERSION = (\d+);/.exec(readFileSync(join(root, 'packages/storage/src/store.ts'), 'utf8'))?.[1]);
const require = createRequire(import.meta.url);
const hashFile = (path) => ({
  path: relative(root, path).replaceAll('\\', '/'),
  bytes: statSync(path).size,
  sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
});
const rebuiltDirectory = mkdtempSync(join(tmpdir(), 'horae-upgrade-rebuild-'));
let rebuilt;
try {
  await loadSchema1(rebuiltDirectory);
  rebuilt = readdirSync(rebuiltDirectory).sort().map((name) => ({
    ...hashFile(join(rebuiltDirectory, name)),
    path: name,
  }));
} finally {
  if (dirname(rebuiltDirectory) === resolve(tmpdir()) && basename(rebuiltDirectory).startsWith('horae-upgrade-rebuild-'))
    rmSync(rebuiltDirectory, { recursive: true, force: true });
}
const testReport = join(output, 'l4a-vitest.json');
const execution = spawnSync(process.execPath, [
  join(root, 'node_modules/vitest/vitest.mjs'), 'run',
  'tests/storage-upgrade-restore.test.ts', 'tests/storage.test.ts',
  'tests/net-operations.test.ts', 'tests/desktop-read-model.test.ts',
  '--reporter=json', `--outputFile=${testReport}`,
], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
writeFileSync(join(output, 'l4a-focused.log'), (execution.stdout ?? '') + (execution.stderr ?? ''));
const report = execution.status === 0 ? JSON.parse(readFileSync(testReport, 'utf8')) : null;
const sqlite = new Database(':memory:');
const sqliteVersion = sqlite.prepare('SELECT sqlite_version() AS version').get().version;
sqlite.close();
const files = [
  'packages/storage/src/backup-restore.ts', 'packages/storage/src/store.ts',
  'packages/storage/src/artifacts.ts', 'packages/storage/src/files.ts',
  'packages/storage/src/desktop-read-model.ts', 'packages/storage/src/index.ts',
  'packages/kernel/src/net-operations.ts', 'packages/kernel/src/engine.ts',
  'tests/storage-upgrade-restore.test.ts', 'tests/fixtures/storage-upgrade-schema1.ts',
  'tests/helpers/backend-branches.ts', 'tools/verify-upgrade-restore.mjs',
  'pnpm-lock.yaml', `${SCHEMA1_SOURCE.root}/manifest.json`,
  ...Object.keys(SCHEMA1_SOURCE.files).map((name) => `${SCHEMA1_SOURCE.root}/snapshot/packages/storage/src/${name}`),
];
const dependencies = [
  process.execPath, require.resolve('typescript'), require.resolve('typescript/package.json'),
  require.resolve('better-sqlite3'), require.resolve('better-sqlite3/package.json'),
  ...Object.keys(require.cache).filter((path) => path.includes('better-sqlite3') && path.endsWith('.node')),
].map(hashFile);
const result = {
  recordedAt: new Date().toISOString(),
  status: execution.status === 0 ? 'PASSED' : 'FAILED',
  command: 'node tools/verify-upgrade-restore.mjs',
  runtime: { node: process.version, modules: process.versions.modules, platform: process.platform, arch: process.arch, sqliteVersion },
  tests: report && { files: report.testResults.length, passed: report.numPassedTests, failed: report.numFailedTests },
  historicalFixture: {
    ...SCHEMA1_SOURCE,
    dataset: 'Synthetic storage-level records authored in the test and written by the unmodified captured schema1 implementation; not a historical production application dataset.',
    rebuild: 'TypeScript CommonJS transpilation, only native dependency import resolved to this installation; current Node/SQLite dependency, not archived binary execution.',
    rebuilt,
  },
  support: { historical: [`schema1 -> schema${targetSchema}`], current: [`schema${targetSchema} backup -> new directory -> recovery`], unverifiedFrozenVersions: [2, 3, 4], scope: 'This storage-level slice only; use verify-application-compatibility.mjs for full frozen application coverage.' },
  limitations: [
    'Backup format1 has no persisted database checksum/signature; quick_check plus runtime hashes establish structural/copy integrity, not authentic historical content.',
    'Windows directory fsync is unavailable through Node; existing platform limitation remains.',
    'Offline verification uses a temporary disk copy because this SQLite build disables immutable URI mode and readonly WAL opens can create sidecars.',
    'No full historical application/model-task, power-loss, GC or live-directory replacement claim.',
  ],
  files: files.map((path) => hashFile(join(root, path))),
  dependencies,
  logs: ['l4a-focused.log', 'l4a-vitest.json'],
};
writeFileSync(join(output, 'l4a-result.json'), JSON.stringify(result, null, 2) + '\n');
process.stdout.write(JSON.stringify({ status: result.status, tests: result.tests, result: 'research/lifecycle-architecture-audit-20261110/l4a-result.json' }) + '\n');
process.exitCode = execution.status === 0 ? 0 : 1;
