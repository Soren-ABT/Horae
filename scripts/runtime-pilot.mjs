import { runMechanisms } from './runtime-mechanisms.mjs';
// Real Docker products plus frozen offline mechanism evaluation. No provider credentials or model calls.
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ArtifactStore, openStore } from '../dist/packages/storage/src/index.js';
import { canonicalJson, BASELINE_POLICY } from '../dist/packages/contracts/src/index.js';
import { HarnessPolicyAuthority } from '../dist/packages/kernel/src/harness-policy.js';
import { RuntimeEvaluationAuthority } from '../dist/packages/kernel/src/runtime-evaluation.js';
import { createWorkspaceRevision } from '../dist/packages/workspaces/src/index.js';
import { DockerExecutionBackend, prepareExecution } from '../dist/packages/execution/src/index.js';
import {
  registeredEnvironments,
  verifyExecutionArtifacts,
} from '../dist/packages/execution/src/artifact-profile.js';
const option = (name) => {
  const i = process.argv.indexOf(name);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`Required: ${name}`);
  return resolve(process.argv[i + 1]);
};
const dataDir = option('--data-dir'),
  output = option('--output');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'runtime-pilot-')),
  environments = registeredEnvironments(dataDir);
await writeFile(
  join(directory, 'execution-environments.json'),
  JSON.stringify({ version: 1, environments }),
);
const artifacts = new ArtifactStore(directory),
  store = openStore(directory),
  backend = new DockerExecutionBackend(directory);
const policy = new HarnessPolicyAuthority(store, artifacts),
  evaluation = new RuntimeEvaluationAuthority(store, artifacts);
const baseline = policy.publish(BASELINE_POLICY),
  candidate = policy.publish({
    ...BASELINE_POLICY,
    name: 'Conditional runtime pilot',
    scheduler: 'CONDITIONAL',
    context: { ...BASELINE_POLICY.context, selector: 'RELEVANT' },
    memory: { ...BASELINE_POLICY.memory, selector: 'SOURCE_MATCH' },
  });
const definitions = [];
const add = (family, variant, language, code, files, expected, split = 'CONFIRMATION') => {
  for (const architecture of ['SINGLE', 'ULTRA']) {
    const id = `${family}-${variant}-${architecture}`;
    definitions.push({
      id,
      family,
      split,
      architecture,
      critical: true,
      promptHash: artifacts.put(
        canonicalJson({
          language,
          code,
          files,
          architecture,
          purpose:
            'Frozen program verifies execution products; actor architecture behavior is verified separately.',
        }),
      ).hash,
      expectedHash: artifacts.put(canonicalJson(expected)).hash,
    });
  }
};
add(
  'development-smoke',
  0,
  'node',
  `import fs from 'node:fs';fs.writeFileSync('result.json',JSON.stringify({value:42}));`,
  {},
  { value: 42 },
  'DEVELOPMENT',
);
for (let n = 1; n <= 3; n++) {
  add(
    'repository',
    n,
    'node',
    `import fs from 'node:fs';
const source=fs.readFileSync('module.mjs','utf8');if(!source.includes('x - 1'))throw Error('source mismatch');
fs.writeFileSync('module.mjs',source.replace('x - 1','x + 1'));
const {inc}=await import('./module.mjs');
const values=Array.from({length:${n * 10}},(_,i)=>inc(i));
fs.writeFileSync('result.json',JSON.stringify({count:values.length,sum:values.reduce((a,b)=>a+b,0),last:values.at(-1)}));`,
    { 'module.mjs': 'export const inc = x => x - 1;' },
    { count: n * 10, sum: (n * 10 * (n * 10 + 1)) / 2, last: n * 10 },
  );
  add(
    'scientific',
    n,
    'python',
    `import json
x=list(range(${n * 8}));y=[3*v+2 for v in x];count=len(x)
sx=sum(x);sy=sum(y);slope=(count*sum(a*b for a,b in zip(x,y))-sx*sy)/(count*sum(a*a for a in x)-sx*sx)
with open('result.json','w') as f: json.dump({'count':count,'slope':slope,'intercept':(sy-slope*sx)/count},f)`,
    {},
    { count: n * 8, slope: 3, intercept: 2 },
  );
  add(
    'batch-data',
    n,
    'node',
    `import fs from 'node:fs';const records=JSON.parse(fs.readFileSync('records.json','utf8'));
const ids=new Set(records.map(r=>r.id));if(ids.size!==records.length)throw Error('duplicate');
const values=records.map(r=>r.value).sort((a,b)=>a-b);
fs.writeFileSync('result.json',JSON.stringify({count:values.length,sum:values.reduce((a,b)=>a+b,0),p95:values[Math.ceil(values.length*.95)-1]}));`,
    {
      'records.json': JSON.stringify(
        Array.from({ length: n * 1000 }, (_, i) => ({ id: 'record-' + i, value: i + 1 })),
      ),
    },
    { count: n * 1000, sum: (n * 1000 * (n * 1000 + 1)) / 2, p95: n * 950 },
  );
  add(
    'long-continuation',
    n,
    'node',
    `import fs from 'node:fs';import {spawnSync} from 'node:child_process';
for(const stop of [${n * 50},${n * 100}]){const child=spawnSync(process.execPath,['step.mjs',String(stop)],{stdio:'pipe'});if(child.status!==0)throw Error(child.stderr.toString());}
const state=JSON.parse(fs.readFileSync('checkpoint.json','utf8'));
fs.writeFileSync('result.json',JSON.stringify({cursor:state.cursor,sum:state.sum,independentRecords:new Set(state.ids).size}));`,
    {
      'step.mjs': `import fs from 'node:fs';let s=fs.existsSync('checkpoint.json')?JSON.parse(fs.readFileSync('checkpoint.json','utf8')):{cursor:0,sum:0,ids:[]};
for(let i=s.cursor+1;i<=Number(process.argv[2]);i++){s.sum+=i;s.ids.push('record-'+i);s.cursor=i;}
fs.writeFileSync('checkpoint.json',JSON.stringify(s));`,
    },
    { cursor: n * 100, sum: (n * 100 * (n * 100 + 1)) / 2, independentRecords: n * 100 },
  );
}
const resourcesHash = artifacts.put(
  canonicalJson({
    purpose: 'MECHANISM',
    models: [],
    environments,
    tasks:
      '4 families x 3 variants x 2 architecture labels; architecture controllers checked by actor/Electron tests',
    execution: { timeoutMs: 15000, outputBytes: 65536 },
    componentHypothesis: 'source selection plus short-tail scheduling',
    limitations:
      'Frozen deterministic programs cannot measure autonomous model quality or establish SINGLE/ULTRA superiority.',
  }),
).hash;
const packHash = evaluation.pack({
  version: 1,
  id: 'runtime-part2-pilot',
  purpose: 'MECHANISM',
  grader: 'CANONICAL_JSON_EXACT_V1',
  resourcesHash,
  cases: definitions,
  limits: { calls: 1, elapsedMs: 60000 },
});
const protocolHash = artifacts.put(
  canonicalJson({
    kind: 'protocol-regression',
    exitCode: 0,
    checks: ['fixture source schema', 'immutable program receipt and product revalidation'],
  }),
).hash;
evaluation.start({
  id: 'pilot',
  packHash,
  baselineHash: baseline.hash,
  candidateHashes: [candidate.hash],
  protocolHash,
  maxCalls: 1000,
  deadline: Date.now() + 3600000,
});
const jobs = [];
async function runCase(c, policyHash) {
  if (!evaluation.canIssue('pilot', 1)) throw Error('PILOT_BUDGET_OR_DEADLINE');
  const start = Date.now(),
    spec = JSON.parse(artifacts.read(c.promptHash)),
    version = policy.get(policyHash);
  const createdAt = new Date().toISOString(),
    script = spec.language === 'node' ? 'main.mjs' : 'main.py';
  const entries = Object.entries({ ...spec.files, [script]: spec.code })
    .map(([path, text]) => {
      const artifact = artifacts.put(text);
      return { path, artifactHash: artifact.hash, size: artifact.size };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt,
    consistency: 'per-file-capture',
    entries,
    totalBytes: entries.reduce((n, e) => n + e.size, 0),
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const summary = {
    id: c.id,
    label: c.id,
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt,
    fileCount: entries.length,
    totalBytes: manifest.totalBytes,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  };
  const workspace = createWorkspaceRevision(directory, randomUUID(), summary),
    environment = environments.find((e) =>
      e.profile.startsWith(spec.language === 'node' ? 'node-' : 'python-'),
    );
  const descriptor = prepareExecution(
    directory,
    {
      jobId: randomUUID(),
      taskId: 'runtime-pilot',
      operationId: c.id,
      workspaceRevisionHash: workspace.revisionHash,
      argv: [spec.language, script],
      timeoutMs: 15000,
      outputLimitBytes: 65536,
      exportPaths: ['result.json'],
    },
    environment,
  );
  let handle = null,
    outputHash = null,
    outcome = 'HARNESS_ERROR',
    reason = null,
    manifestHash = null;
  try {
    const ready = await backend.prepare(descriptor);
    handle = ready.handle;
    if (ready.status !== 'PREPARED') throw Error(ready.reason);
    let observed = await backend.start(descriptor, handle);
    while (observed.state === 'RUNNING' && Date.now() - start < 50000) {
      await new Promise((r) => setTimeout(r, 100));
      observed = await backend.inspect(descriptor, handle);
    }
    if (observed.state !== 'EXITED' || observed.exitCode !== 0)
      throw Error('PROGRAM_FAILED: ' + observed.reason);
    const collected = await backend.collect(descriptor, handle);
    if (collected.status !== 'COLLECTED') throw Error(collected.reason);
    const products = verifyExecutionArtifacts(
      artifacts,
      collected.output.artifactManifestHash,
      descriptor,
      { ...handle, exitCode: 0 },
    );
    outputHash = products.entries.find((e) => e.path === 'result.json')?.artifactHash ?? null;
    if (!outputHash) throw Error('MISSING_RESULT');
    manifestHash = collected.output.artifactManifestHash;
    outcome = 'COMPLETED';
  } catch (error) {
    reason = String(error);
  } finally {
    if (handle) {
      if ((await backend.inspect(descriptor, handle)).state === 'RUNNING')
        await backend.cancel(descriptor, handle);
      const cleaned = await backend.cleanup(descriptor, handle);
      if (cleaned.status !== 'CLEANED') {
        outcome = 'HARNESS_ERROR';
        reason = cleaned.reason;
      }
    }
  }
  const receipt = {
    caseId: c.id,
    policyHash: version.hash,
    descriptor,
    handle,
    outcome,
    outputHash,
    manifestHash,
    reason,
  };
  const result = evaluation.record('pilot', {
    attemptId: descriptor.request.jobId,
    caseId: c.id,
    policyHash,
    outcome,
    outputHash,
    receiptHash: artifacts.put(canonicalJson(receipt)).hash,
    cost: {
      modelCalls: 0,
      verificationCalls: 1,
      elapsedMs: Date.now() - start,
      repeatedWork: 0,
      costMicroUsd: 0,
    },
  });
  jobs.push({ caseId: c.id, policyHash, status: result.status, receiptHash: result.receiptHash });
  console.log(
    `${jobs.length}: ${c.id} ${policyHash === baseline.hash ? 'baseline' : 'candidate'} ${result.status}`,
  );
}

try {
  for (const c of evaluation.cases('pilot'))
    for (const p of [baseline.hash, candidate.hash]) await runCase(c, p);
  evaluation.select('pilot', candidate.hash);
  let index = 0;
  for (const c of evaluation.cases('pilot')) {
    const pair = index++ % 2 ? [candidate.hash, baseline.hash] : [baseline.hash, candidate.hash];
    for (const p of pair) await runCase(c, p);
  }
  const result = evaluation.finish('pilot');
  const mechanismPath = await runMechanisms(directory);
  const mechanisms = JSON.parse(await readFile(mechanismPath, 'utf8'));
  await writeFile(
    join(directory, 'report.json'),
    JSON.stringify({ ...result, mechanisms, jobs }, null, 2),
  );
  console.log(`Report: ${join(directory, 'report.json')}`);
  if (jobs.some((j) => j.status !== 'PASS')) process.exitCode = 1;
} finally {
  store.close();
}
