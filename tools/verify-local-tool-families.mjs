import { createHash } from 'node:crypto';
import { readFileSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const output=join(root,'research/lifecycle-architecture-audit-20261110');
const report=join(output,'tool-local-vitest.json');
const specs=['tool-local-families','approval-kernel','research-state','research-sources','program-broker','ultra-resources-kernel'].map(name=>`tests/${name}.test.ts`);
const run=spawnSync(process.execPath,[join(root,'node_modules/vitest/vitest.mjs'),'run',...specs,'--reporter=json',`--outputFile=${report}`],{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024});
writeFileSync(join(output,'tool-local-focused.log'),(run.stdout??'')+(run.stderr??''));
const tests=run.status===0?JSON.parse(readFileSync(report,'utf8')):null;
const files=['packages/kernel/src/local-tool-support.ts','packages/kernel/src/object-tool-lifecycle.ts','packages/kernel/src/research-tool-lifecycle.ts','packages/kernel/src/program-tool-lifecycle.ts','packages/kernel/src/engine.ts','tests/tool-local-families.test.ts',...specs.filter(path=>!path.endsWith('/tool-local-families.test.ts')),'tools/verify-local-tool-families.mjs'];
const result={recordedAt:new Date().toISOString(),status:run.status===0?'PASSED':'FAILED',command:'node tools/verify-local-tool-families.mjs',runtime:{node:process.version,platform:process.platform,arch:process.arch},tests:tests&&{files:tests.testResults.length,passed:tests.numPassedTests,failed:tests.numFailedTests},scope:'Actor-local object/procedure/research/program/local workspace-log families; source tests only, integrated build/worker RPC and full suite verified separately by root.',files:files.map(path=>({path,sha256:createHash('sha256').update(readFileSync(join(root,path))).digest('hex')})),logs:['tool-local-focused.log','tool-local-vitest.json'],baseline:'tool-local-baseline.json; tool-local-source-baseline/engine.ts'};
writeFileSync(join(output,'tool-local-result.json'),JSON.stringify(result,null,2)+'\n');
process.stdout.write(JSON.stringify({status:result.status,tests:result.tests})+'\n');
process.exitCode=run.status===0?0:1;
