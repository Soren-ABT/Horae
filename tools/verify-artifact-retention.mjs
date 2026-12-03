import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)),'..');
const output = join(root,'research/lifecycle-architecture-audit-20261110');
const testReport = join(output,'l4b-vitest.json');
const execution = spawnSync(process.execPath,[join(root,'node_modules/vitest/vitest.mjs'),'run',
  'tests/artifact-retention.test.ts','tests/storage-upgrade-restore.test.ts','tests/storage.test.ts','tests/workspaces.test.ts',
  '--reporter=json',`--outputFile=${testReport}`],{ cwd:root,encoding:'utf8',maxBuffer:8*1024*1024 });
writeFileSync(join(output,'l4b-focused.log'),(execution.stdout??'')+(execution.stderr??''));
const tests = execution.status === 0 ? JSON.parse(readFileSync(testReport,'utf8')) : null;
const files = ['packages/kernel/src/artifact-retention.ts','packages/kernel/src/artifact-retention-policy.ts',
  'tests/artifact-retention.test.ts','tools/artifact-retention.mjs','tools/verify-artifact-retention.mjs',
  'packages/storage/src/artifacts.ts','packages/storage/src/store.ts','packages/storage/src/backup-restore.ts',
  'packages/workspaces/src/index.ts','packages/kernel/src/navigation-state.ts','packages/contracts/src/project.ts',
  'packages/contracts/src/workspace.ts','packages/contracts/src/net-operation.ts'];
const result = { recordedAt:new Date().toISOString(),status:execution.status === 0?'PASSED':'FAILED',
  runtime:{ node:process.version,platform:process.platform,arch:process.arch },
  command:'node tools/verify-artifact-retention.mjs',
  tests:tests && { files:tests.testResults.length,passed:tests.numPassedTests,failed:tests.numFailedTests },
  scope:'Explicit partial reference inventory and offline dry-run only. Every report has canDelete:false; unsupported kinds, versions, receipts, events and unsettled publications block candidates.',
  files:files.map(path=>({ path,sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex') })),
  logs:['l4b-focused.log','l4b-vitest.json'],
};
writeFileSync(join(output,'l4b-result.json'),JSON.stringify(result,null,2)+'\n');
process.stdout.write(JSON.stringify({ status:result.status,tests:result.tests })+'\n');
process.exitCode=execution.status === 0?0:1;
