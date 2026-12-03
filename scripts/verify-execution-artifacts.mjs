import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { ArtifactStore } from '../dist/packages/storage/src/index.js';
import { canonicalJson } from '../dist/packages/contracts/src/index.js';
import { createWorkspaceRevision } from '../dist/packages/workspaces/src/index.js';
import { DockerExecutionBackend, prepareExecution } from '../dist/packages/execution/src/index.js';
import {
  registeredEnvironments,
  verifyExecutionArtifacts,
} from '../dist/packages/execution/src/artifact-profile.js';

const option = (name) => {
  const at = process.argv.indexOf(name);
  if (at < 0 || !process.argv[at + 1]) throw new Error(`Required: ${name}`);
  return resolve(process.argv[at + 1]);
};
const dataDir = option('--data-dir'),
  output = option('--output');
const environments = registeredEnvironments(dataDir);
assert.equal(environments.length, 2, 'Prepare the artifact execution images first');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'artifact-acceptance-'));
await writeFile(
  join(directory, 'execution-environments.json'),
  JSON.stringify({ version: 1, environments }),
);
const artifacts = new ArtifactStore(directory),
  backend = new DockerExecutionBackend(directory),
  results = [];
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function scenario(name, language, code, expected, cancel = false, broker = false) {
  const environment = environments.find((item) =>
    item.profile.startsWith(language === 'node' ? 'node-' : 'python-'),
  );
  const probe = await backend.probe(environment);
  assert.equal(probe.status, 'AVAILABLE', `${name}: ${probe.reason}`);
  const script = language === 'node' ? 'main.mjs' : 'main.py',
    createdAt = new Date().toISOString();
  const content = artifacts.put(code),
    entries = [{ path: script, artifactHash: content.hash, size: content.size }];
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: 'project-readonly-v1',
    createdAt,
    consistency: 'per-file-capture',
    entries,
    totalBytes: content.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const summary = {
    id: name,
    label: name,
    manifestHash: artifacts.put(canonicalJson(manifest)).hash,
    createdAt,
    fileCount: 1,
    totalBytes: content.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  };
  const workspace = createWorkspaceRevision(directory, name, summary);
  const prepared = prepareExecution(
    directory,
    {
      jobId: randomUUID(),
      taskId: 'artifact-acceptance',
      operationId: name,
      workspaceRevisionHash: workspace.revisionHash,
      argv: [language, script],
      timeoutMs: 15000,
      outputLimitBytes: 65536,
      exportPaths: ['result.json'],
      ...(broker ? { programBroker: true } : {}),
    },
    environment,
  );
  artifacts.put(canonicalJson(prepared));
  let handle = null;
  try {
    const ready = await backend.prepare(prepared);
    handle = ready.handle;
    assert.equal(ready.status, 'PREPARED', ready.reason);
    assert.ok(handle.userExecId, 'Persist original user exec identity before START');
    await writeFile(
      join(directory, `${name}-issued.json`),
      JSON.stringify({ prepared, handle }, null, 2),
    );
    const started = Date.now(),
      brokerRequests = [];
    let observation = await backend.start(
      prepared,
      handle,
      broker
        ? {
            canContinue: async () => !cancel || Date.now() - started < 350,
            request: async (request) => {
              brokerRequests.push(request);
              const result = { count: request.args.limit };
              return {
                localRequestId: request.localRequestId,
                status: 'SETTLED',
                result,
                receiptHash: artifacts.put(canonicalJson({ request, result })).hash,
              };
            },
          }
        : undefined,
    );
    if (broker)
      await writeFile(
        join(directory, `${name}-broker.json`),
        JSON.stringify(brokerRequests, null, 2),
      );
    if (cancel) observation = await backend.cancel(prepared, handle);
    const deadline = Date.now() + 20000;
    while (observation.state === 'RUNNING' && Date.now() < deadline) {
      await wait(100);
      observation = await backend.inspect(prepared, handle);
    }
    assert.equal(observation.state, 'EXITED', observation.reason);
    assert.notEqual(observation.exitCode, null);
    if (cancel) {
      assert.notEqual(observation.exitCode, 0);
      results.push({ name, status: 'PASS', exitCode: observation.exitCode, cancelled: true });
      return;
    }
    assert.equal(observation.exitCode, 0);
    const collected = await backend.collect(prepared, handle);
    if (expected === 'REJECT') {
      assert.equal(collected.status, 'ERROR', 'Special files must not be exported');
      results.push({ name, status: 'PASS', rejected: true, reason: collected.reason });
      return;
    }
    assert.equal(collected.status, 'COLLECTED', collected.reason);
    assert.equal(collected.output.completeness, 'OUTPUTS_VERIFIED');
    const exported = verifyExecutionArtifacts(
      artifacts,
      collected.output.artifactManifestHash,
      prepared,
      { ...handle, exitCode: observation.exitCode },
    );
    const entry = exported.entries.find((item) => item.path === 'result.json');
    assert.ok(entry);
    assert.deepEqual(JSON.parse(artifacts.read(entry.artifactHash)), expected);
    // Read again from retained originals, after export, independently of console text.
    verifyExecutionArtifacts(artifacts, collected.output.artifactManifestHash, prepared, {
      ...handle,
      exitCode: observation.exitCode,
    });
    results.push({
      name,
      status: 'PASS',
      environmentId: environment.id,
      manifestHash: collected.output.artifactManifestHash,
      outputHash: entry.artifactHash,
      exitCode: observation.exitCode,
    });
  } finally {
    if (handle) {
      const state = await backend.inspect(prepared, handle);
      if (state.state === 'RUNNING') await backend.cancel(prepared, handle);
      const cleanup = await backend.cleanup(prepared, handle);
      assert.equal(cleanup.status, 'CLEANED', cleanup.reason);
    }
  }
}

try {
  await scenario(
    'node-batch',
    'node',
    `import fs from 'node:fs';
const values = Array.from({length:10000}, (_,i)=>i+1);
fs.writeFileSync('result.json', JSON.stringify({count:values.length,sum:values.reduce((a,b)=>a+b,0)}));`,
    { count: 10000, sum: 50005000 },
  );
  await scenario(
    'python-batch',
    'python',
    `import json
with open('result.json','w') as f: json.dump({'count':10000,'sum':sum(range(1,10001))},f)`,
    { count: 10000, sum: 50005000 },
  );
  await scenario(
    'background-writer',
    'node',
    `import fs from 'node:fs'; import {spawn} from 'node:child_process';
fs.writeFileSync('result.json', JSON.stringify({value:42}));
const child=spawn(process.execPath,['-e',"setInterval(()=>require('fs').writeFileSync('background.txt','still writing'),10)"],{detached:true,stdio:'ignore'});child.unref();`,
    { value: 42 },
  );
  await scenario(
    'symlink-output',
    'node',
    `import fs from 'node:fs'; fs.symlinkSync('/etc/passwd','result.json');`,
    'REJECT',
  );
  await scenario('cancel-python', 'python', 'import time\ntime.sleep(60)', null, true);
  await scenario(
    'node-program-broker',
    'node',
    `import fs from 'node:fs';import readline from 'node:readline';
const rl=readline.createInterface({input:process.stdin}),it=rl[Symbol.asyncIterator](),counts=[];
for(let n=1;n<=2;n++) { console.log(JSON.stringify({programJobId:process.env.HORAE_PROGRAM_JOB_ID,localRequestId:'r'+n,toolId:'objects.list',toolVersion:1,args:{limit:n},dependencies:[]}));const line=await it.next();counts.push(JSON.parse(line.value).result.count); }
fs.writeFileSync('result.json',JSON.stringify({counts}));rl.close();process.stdin.destroy();`,
    { counts: [1, 2] },
    false,
    true,
  );
  await scenario(
    'python-program-broker',
    'python',
    `import os,json,sys
counts=[]
for n in [1,2]:
 print(json.dumps({'programJobId':os.environ['HORAE_PROGRAM_JOB_ID'],'localRequestId':'r'+str(n),'toolId':'objects.list','toolVersion':1,'args':{'limit':n},'dependencies':[]}),flush=True)
 counts.append(json.loads(sys.stdin.readline())['result']['count'])
with open('result.json','w') as f: json.dump({'counts':counts},f)`,
    { counts: [1, 2] },
    false,
    true,
  );
  await scenario(
    'cancel-program-broker',
    'python',
    'import time\ntime.sleep(60)',
    null,
    true,
    true,
  );

  console.log(
    `All ${results.length} real Docker acceptance scenarios passed. Evidence: ${directory}`,
  );
} catch (error) {
  results.push({ status: 'FAIL', reason: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
  console.error(results.at(-1).reason);
} finally {
  await writeFile(
    join(directory, 'acceptance.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), scenarios: results }, null, 2),
  );
}
