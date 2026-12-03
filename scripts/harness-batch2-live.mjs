import { createInterface } from 'node:readline';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

async function pilot(apiKey, models) {
  const [
    { openStore, ArtifactStore },
    { Engine },
    { ModelResourceAuthority },
    { NavigationAuthority },
    { ApprovalAuthority },
    { createAndStartResourceTask },
    { ObjectAuthority },
    { HarnessPolicyAuthority },
    { RuntimeEvaluationAuthority },
    { EvaluationTrialAuthority },
    { KernelClient },
    { runRuntimeEvaluationTrial: runMemoryEvaluationTrial },
    { canonicalJson },
  ] = await Promise.all([
    import('../dist/packages/storage/src/index.js'),
    import('../dist/packages/kernel/src/engine.js'),
    import('../dist/packages/kernel/src/model-resources.js'),
    import('../dist/packages/kernel/src/navigation-state.js'),
    import('../dist/packages/kernel/src/approval-state.js'),
    import('../dist/packages/kernel/src/task-resource-open.js'),
    import('../dist/packages/kernel/src/object-state.js'),
    import('../dist/packages/kernel/src/harness-policy.js'),
    import('../dist/packages/kernel/src/runtime-evaluation.js'),
    import('../dist/packages/kernel/src/evaluation-trials.js'),
    import('../dist/packages/kernel/src/index.js'),
    import('../dist/packages/control/src/evaluation-host.js'),
    import('../dist/packages/contracts/src/index.js'),
  ]);
  if (!models.some((m) => m.id === 'deepseek-flash')) throw Error('PILOT_MODEL_UNAVAILABLE');
  const directory = resolve(
    'research/tools-model-memory-implementation-guide-20261105',
    'live-pilot-' + new Date().toISOString().replace(/[:.]/g, '-'),
  );
  const dataDir = resolve(directory, 'runtime');
  mkdirSync(directory, { recursive: true });
  let store = openStore(dataDir);
  const artifacts = new ArtifactStore(dataDir);
  const ownerId = randomUUID(),
    owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    resources = new ModelResourceAuthority(store, artifacts);
  resources.saveApi(
    {
      version: 2,
      id: 'deepseek-pilot',
      revision: 1,
      label: 'Transient DeepSeek pilot',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'deepseek-pilot',
      quota: { concurrency: 2 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  resources.saveModel({
    id: 'flash',
    apiConnectionId: 'deepseek-pilot',
    model: 'deepseek-flash',
    maxOutputTokens: 1600,
    parameters: { thinking: 'disabled', reasoningEffort: 'low' },
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools: true },
  });
  for (const role of ['COMMANDER', 'LARGE_EXECUTOR'])
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId: 'flash' }],
      defaultModelEntryId: 'flash',
    });
  resources.savePreferences({
    expectedRevision: 0,
    contextManagement: false,
    limits: { maxCalls: 6, maxSteps: 6 },
  });
  const policies = new HarnessPolicyAuthority(store, artifacts),
    trials = new EvaluationTrialAuthority(store, artifacts);
  const cases = [],
    tasks = [],
    arms = [],
    recipes = {};
  for (const architecture of ['SINGLE', 'ULTRA']) {
    for (const split of ['DEVELOPMENT', 'CONFIRMATION']) {
      const id = architecture + '-' + split;
      const content = {
        nonce: randomUUID(),
        values: split === 'DEVELOPMENT' ? [10, 20] : [7, 17, 27],
      };
      const inputHash = artifacts.put(canonicalJson(content)).hash;
      const prompt =
        'Read the full contents of the indexed dataset labeled pilot-facts.json using the available object tools. ' +
        'Do not infer its contents from a reference. Return a candidate whose message is exactly JSON with fields nonce ' +
        'and mean, copying nonce and calculating the arithmetic mean of values. This is one simple lookup; no other work is needed. ' +
        'If tools are only discoverable, discover objects.list and objects.read, then use the returned schemas.';
      for (const mode of ['DIRECT', 'DISCOVER']) {
        const taskId = randomUUID();
        let created = store.transaction(() =>
          createAndStartResourceTask(
            engine,
            new NavigationAuthority(store, artifacts, owner),
            {
              requestId: randomUUID(),
              taskId,
              goal: prompt,
              strategy: architecture,
              autoReasoning: false,
            },
            new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
            resources,
          ),
        );
        new ObjectAuthority(store, artifacts).index(
          created.view.task,
          null,
          'pilot-input',
          inputHash,
          'dataset',
          'pilot-facts.json',
        );
        engine.userStop({
          taskId,
          expectedRevision: engine.view(taskId).task.revision,
          expectedOwnerEpoch: engine.view(taskId).task.ownerEpoch,
          expectedRunId: store.getRecord('user-state', taskId).runId,
          action: 'INTERRUPT',
        });
        if (!recipes[mode]) {
          engine.userMemoryControl({
            taskId,
            expectedRevision: engine.view(taskId).task.revision,
            action: { kind: 'CREATE_V6_POLICY' },
          });
          const base = policies.list().find((p) => p.manifest.version === 6).manifest;
          recipes[mode] = policies.publish({
            ...base,
            name: 'Batch 2 live ' + mode,
            manager: { ...base.manager, enabled: false },
            delegation: { ...base.delegation, workPlans: false, decisions: 'CURRENT' },
            memoryLearning: { ...base.memoryLearning, consolidation: 'OFF', discovery: 'OFF' },
            toolSurface: { mode, coreTools: [] },
          }).hash;
        }
        policies.select(taskId, recipes[mode], true);
        engine.userStart({
          taskId,
          expectedRevision: engine.view(taskId).task.revision,
          maxSteps: 6,
        });
        const runId = store.getRecord('user-state', taskId).runId;
        const resourcesHash = trials.resourceIdentity(taskId);
        if (!arms.some((a) => a.arm === mode && a.architecture === architecture))
          arms.push({ arm: mode, policyHash: recipes[mode], architecture, resourcesHash });
        const oldCase = cases.find((c) => c.id === id);
        if (!oldCase)
          cases.push({
            id,
            family: split === 'DEVELOPMENT' ? 'lookup-development' : 'lookup-heldout',
            split,
            architecture,
            promptHash: artifacts.put(prompt).hash,
            expectedHash: artifacts.put(
              canonicalJson({
                nonce: content.nonce,
                mean: content.values.reduce((a, b) => a + b, 0) / content.values.length,
              }),
            ).hash,
            initialStateHash: trials.initialState(taskId, true),
            critical: true,
            capability: 'TOOL_SURFACE',
          });
        else if (oldCase.initialStateHash !== trials.initialState(taskId, true))
          throw Error('PILOT_INPUT_MISMATCH');
        tasks.push({ taskId, runId, mode, architecture, split, caseId: id, inputHash });
      }
    }
  }
  const evaluation = new RuntimeEvaluationAuthority(store, artifacts);
  const hypothesis = {
    question: 'Can DISCOVER complete the same exact source lookup as DIRECT?',
    frozenAt: new Date().toISOString(),
    models,
    scope: 'Development pilot only; no default promotion',
    unsupported: [
      {
        arm: 'PROGRAM',
        reason: 'Docker daemon unavailable; no equivalent isolated program environment',
      },
    ],
    tasks: tasks.map(({ taskId, inputHash, mode, architecture, split }) => ({
      taskId,
      inputHash,
      mode,
      architecture,
      split,
    })),
    limits: { httpCalls: 35, maxInputBytes: 262144, maxOutputTokens: 1600, perTaskCalls: 6 },
    pricing: {
      source: 'https://api-docs.deepseek.com/quick_start/pricing/',
      frozenAt: new Date().toISOString(),
      denomination: 'USD per million native tokens',
      peakUpperEstimate: { cacheMiss: 0.3, cacheHit: 0.006, output: 1.2 },
      interpretation:
        'Configured call accounting; separate native usage estimate, not a vendor invoice',
    },
  };
  const packHash = evaluation.pack({
    version: 2,
    id: 'batch2-live',
    purpose: 'MODEL_QUALITY',
    grader: 'CANONICAL_JSON_EXACT_V1',
    resourcesHash: arms[0].resourcesHash,
    harnessComparison: {
      version: 1,
      phase: 'PILOT',
      axis: 'TOOL_SURFACE',
      hypothesisHash: artifacts.put(canonicalJson(hypothesis)).hash,
      armBindings: arms,
      pilotReceiptHashes: [],
    },
    cases,
    statistics: {
      method: 'PAIRED_FAMILY_BOOTSTRAP_95_V2',
      seed: 20261105,
      samples: 2000,
      repetitions: 1,
    },
    limits: { calls: 6, elapsedMs: 180000 },
  });
  evaluation.start({
    id: 'batch2-live',
    packHash,
    baselineHash: recipes.DIRECT,
    candidateHashes: [recipes.DISCOVER],
    protocolHash: artifacts.put(
      canonicalJson({
        kind: 'protocol-regression',
        exitCode: 0,
        checks: [
          '8 affected files / 157 offline tests before pilot; final regression recorded separately',
        ],
      }),
    ).hash,
    maxCalls: 35,
    deadline: Date.now() + 1800000,
  });
  writeFileSync(
    resolve(directory, 'preregistration.json'),
    canonicalJson({ packHash, hypothesis, recipes, cases }),
  );
  store.releaseOwner(owner.id, owner.epoch);
  store.close();
  if (process.argv.includes('--prepare-only')) {
    console.log(JSON.stringify({ event: 'pilot-prepared', directory, packHash }));
    return;
  }
  let httpCalls = 0;
  const boundedFetch = async (input, init) => {
    if (httpCalls >= 35 || Buffer.byteLength(String(init?.body ?? '')) > 262144)
      throw Error('PILOT_HTTP_BUDGET');
    httpCalls++;
    const response = await fetch(input, init);
    console.log(JSON.stringify({ event: 'http', ordinal: httpCalls, status: response.status }));
    return response;
  };
  const outcomes = [];
  for (const split of ['DEVELOPMENT', 'CONFIRMATION']) {
    const client = await KernelClient.open(dataDir);
    try {
      for (const task of tasks.filter((t) => t.split === split)) {
        const current = await client.request('control.userTask', { taskId: task.taskId });
        if (current.run?.state === 'PAUSED') {
          const input = {
            taskId: task.taskId,
            runId: task.runId,
            expectedRevision: current.view.task.revision,
          };
          await client.request('control.userResume', {
            id: randomUUID(),
            hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
            input,
          });
        }
        console.log(JSON.stringify({ event: 'trial-start', ...task }));
        const outcome = await runMemoryEvaluationTrial(
          client,
          dataDir,
          {
            experimentId: 'batch2-live',
            trial: {
              id: task.taskId,
              experimentId: 'batch2-live',
              caseId: task.caseId,
              taskId: task.taskId,
              runId: task.runId,
              policyHash: recipes[task.mode],
              checkpointHash: null,
            },
          },
          {
            credential: () => ({
              apiKey,
              lease: {
                apiConnectionId: 'deepseek-pilot',
                credentialGeneration: 1,
                quotaGroupId: 'deepseek-pilot',
              },
            }),
            fetch: boundedFetch,
            requestTimeoutMs: 90000,
            signal: AbortSignal.timeout(180000),
          },
        );
        outcomes.push({ task, outcome });
        console.log(
          JSON.stringify({ event: 'trial-result', caseId: task.caseId, mode: task.mode, outcome }),
        );
      }
    } finally {
      await client.close();
    }
    store = openStore(dataDir);
    if (split === 'DEVELOPMENT')
      new RuntimeEvaluationAuthority(store, artifacts).select('batch2-live', recipes.DISCOVER);
    store.close();
  }
  store = openStore(dataDir);
  try {
    const result = new RuntimeEvaluationAuthority(store, artifacts).finish('batch2-live');
    const receipts = outcomes.map((o) =>
      new EvaluationTrialAuthority(store, artifacts).receipt(o.outcome.receiptHash),
    );
    const nativeUsage = store.listRecords('model-result').map((r) => ({
      operationId: r.operationId,
      usage: r.nativeUsage ?? null,
      billing: r.billing,
    }));
    const summary = {
      directory,
      dataDir,
      httpCalls,
      report: result,
      outcomes,
      receipts,
      nativeUsage,
      unsupported: hypothesis.unsupported,
      pricing: hypothesis.pricing,
    };
    writeFileSync(resolve(directory, 'summary.json'), canonicalJson(summary));
    console.log(
      JSON.stringify({
        event: 'pilot-finished',
        directory,
        httpCalls,
        statuses: outcomes.map((o) => o.outcome.status),
        defaultEligible: result.report.eligibleForDefault,
      }),
    );
  } finally {
    store.close();
  }
}

async function credential() {
  if (process.env.HORAE_DEEPSEEK_API_KEY) return process.env.HORAE_DEEPSEEK_API_KEY;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdout.write('Waiting for credential on stdin.\n');
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    input.close();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    const value = JSON.parse(line);
    if (typeof value.apiKey === 'string' && value.apiKey) return value.apiKey;
    break;
  }
  throw new Error('A transient API credential is required');
}

const apiKey = process.argv.includes('--prepare-only') ? null : await credential();
try {
  if (process.argv.includes('--prepare-only')) {
    await pilot(null, [{ id: 'deepseek-flash', dryRun: true }]);
  } else {
    const response = await fetch('https://api.deepseek.com/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`MODEL_DISCOVERY_HTTP_${response.status}`);
    const metadata = await response.json();
    const models = (metadata.data ?? []).map((m) => ({
      id: m.id,
      name: m.name ?? null,
      contextWindow: m.context_window ?? null,
      effort: m.effort ?? null,
      apiCapabilities: m.api_capabilities ?? null,
    }));
    console.log(JSON.stringify({ status: 'READY', models }));
    if (!process.argv.includes('--check')) await pilot(apiKey, models);
  }
} catch (error) {
  // SDK/request objects may contain authentication headers. Emit only a fixed diagnostic.
  console.error(
    error instanceof Error && /^[A-Z_]+(?:_\d+)?$/.test(error.message)
      ? error.message
      : 'PILOT_OR_MODEL_DISCOVERY_FAILED',
  );
  console.error(
    JSON.stringify({
      code: error?.code ?? null,
      name: error?.name ?? null,
      issues: Array.isArray(error?.issues)
        ? error.issues.map(({ path, code }) => ({ path, code }))
        : null,
    }),
  );
  process.exitCode = 1;
}
