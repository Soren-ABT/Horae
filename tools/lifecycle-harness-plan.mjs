import { randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import {
  hash,
  readResourceSource,
  taskDefinitions,
  orderedTrials,
  writeJson,
  loadHarnessApi,
  runnerIdentity,
  EXPERIMENT_ENDPOINT,
  readCarryBudget,
  harnessLimits,
  STRICT_OUTPUT_DEVELOPMENT,
  reservedDevelopmentDefinition,
} from './lifecycle-harness-common.mjs';

function configure(api, store, artifacts, source, limits) {
  const resources = new api.ModelResourceAuthority(store, artifacts);
  resources.saveApi(
    {
      version: 2,
      id: source.api.id,
      revision: 1,
      label: 'Frozen lifecycle pilot account',
      provider: source.api.provider,
      endpoint: EXPERIMENT_ENDPOINT,
      credentialRef: source.api.credentialRef,
      credentialGeneration: source.api.credentialGeneration,
      quotaGroupId: source.api.quotaGroupId,
      quota: source.api.quota,
      enabled: true,
      deleted: false,
    },
    null,
  );
  resources.saveModel({
    id: source.model.id,
    apiConnectionId: source.api.id,
    model: source.model.model,
    label: 'Frozen lifecycle pilot model',
    parameters: { thinking: 'disabled', reasoningEffort: 'low' },
    capabilities: { ...source.model.capabilities, nativeTools: true },
    maxOutputTokens: limits.outputTokens,
  });
  for (const role of ['COMMANDER', 'LARGE_EXECUTOR'])
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId: source.model.id }],
      defaultModelEntryId: source.model.id,
    });
  resources.savePreferences({
    expectedRevision: 0,
    strategy: 'SINGLE',
    contextManagement: false,
    autoReasoning: false,
    workspaceEdits: false,
    approvalMode: 'ASK',
    pinnedModelEntryId: source.model.id,
    limits: { maxCalls: limits.callsPerTrial, maxSteps: limits.callsPerTrial },
  });
  return resources;
}

function openTask(api, store, artifacts, owner, resources, definition, policyHash, limits) {
  const engine = new api.Engine(store, artifacts, owner),
    taskId = randomUUID();
  const created = store.transaction(() =>
    api.createAndStartResourceTask(
      engine,
      new api.NavigationAuthority(store, artifacts, owner),
      {
        requestId: randomUUID(),
        taskId,
        goal: definition.goal,
        strategy: 'SINGLE',
        autoReasoning: false,
      },
      new api.ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
      resources,
    ),
  );
  const inputHash = artifacts.put(api.canonicalJson(definition.input)).hash;
  new api.ObjectAuthority(store, artifacts).index(
    created.view.task,
    null,
    'lifecycle-input',
    inputHash,
    'dataset',
    'source-data.json',
  );
  engine.userStop({
    taskId,
    expectedRunId: created.runId,
    expectedOwnerEpoch: engine.view(taskId).task.ownerEpoch,
    action: 'INTERRUPT',
  });
  if (!policyHash) {
    engine.userMemoryControl({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      action: { kind: 'CREATE_V6_POLICY' },
    });
    return { engine, taskId, inputHash };
  }
  new api.HarnessPolicyAuthority(store, artifacts).select(taskId, policyHash, true);
  engine.userStart({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    maxSteps: limits.callsPerTrial,
  });
  return { taskId, inputHash, runId: store.getRecord('user-state', taskId).runId };
}

function freezeTasks(api, store, artifacts, owner, resources, definitions, policies, limits) {
  const trials = new api.EvaluationTrialAuthority(store, artifacts),
    tasks = [],
    cases = [];
  for (const definition of definitions) {
    const frozen = {
      id: definition.id,
      family: definition.family,
      independentGroupId: definition.family,
      split: definition.split,
      architecture: 'SINGLE',
      critical: true,
      capability: 'TOOL_SURFACE',
      promptHash: artifacts.put(definition.goal).hash,
      expectedHash: artifacts.put(api.canonicalJson(definition.expected)).hash,
      graderSpecHash: null,
      initialStateHash: null,
      resourcesHash: null,
      armResources: {},
    };
    for (let repetition = 0; repetition < limits.repetitions; repetition++)
      for (const arm of ['DIRECT', 'DISCOVER']) {
        const created = openTask(
          api,
          store,
          artifacts,
          owner,
          resources,
          definition,
          policies[arm],
          limits,
        );
        const initialStateHash = trials.initialState(created.taskId, true, 3),
          resourcesHash = trials.resourceIdentity(created.taskId, 3);
        if (frozen.initialStateHash && frozen.initialStateHash !== initialStateHash)
          throw Error('HARNESS_INPUTS_NOT_MATCHED');
        if (frozen.resourcesHash && frozen.resourcesHash !== resourcesHash)
          throw Error('HARNESS_RESOURCES_NOT_MATCHED');
        frozen.initialStateHash = initialStateHash;
        frozen.resourcesHash = resourcesHash;
        frozen.armResources[policies[arm]] = resourcesHash;
        frozen.graderSpecHash ??= artifacts.put(
          api.canonicalJson({
            kind: 'ALL_OF',
            checks: [
              { kind: 'EXACT_JSON' },
              { kind: 'EVIDENCE_BOUND', requiredHashes: [created.inputHash] },
            ],
          }),
        ).hash;
        tasks.push({
          ...created,
          trialId: 'lifecycle-' + created.taskId,
          caseId: definition.id,
          split: definition.split,
          repetition,
          arm,
          policyHash: policies[arm],
          architecture: 'SINGLE',
        });
      }
    cases.push(frozen);
  }
  return { tasks: orderedTrials(tasks), cases };
}

function registerExperiment(
  api,
  store,
  artifacts,
  { frozen, design, policies, baselineHash, protocol, profile, limits },
) {
  const pack = {
    version: 3,
    id: profile === STRICT_OUTPUT_DEVELOPMENT ? profile : 'lifecycle-harness-v1',
    purpose: 'MODEL_QUALITY',
    grader: 'CANONICAL_JSON_EXACT_V1',
    cases: frozen.cases,
    resourcesHash: frozen.cases[0].resourcesHash,
    limits: { calls: limits.callsPerTrial, elapsedMs: limits.elapsedMs },
    confirmationDesign: {
      phase: 'PILOT',
      primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
      population:
        profile === STRICT_OUTPUT_DEVELOPMENT
          ? 'Two public authored development-only strict output tasks; not P09 confirmation'
          : 'Two public authored lifecycle tasks',
      independentUnit: 'Task family; repeated model samples are not new independent task families',
      repetitions: limits.repetitions,
      minimumImprovement: 0,
      method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
      buildHash: protocol.record.buildHash,
      requiredChecks: ['lifecycle-harness-entry-preflight'],
      expectedDefaultsByArchitecture: { SINGLE: baselineHash },
    },
    harnessComparison: {
      version: 1,
      phase: 'PILOT',
      axis: 'TOOL_SURFACE',
      hypothesisHash: artifacts.put(api.canonicalJson(design)).hash,
      armBindings: ['DIRECT', 'DISCOVER'].map((arm) => ({
        arm,
        policyHash: policies[arm],
        architecture: 'SINGLE',
        resourcesHash: frozen.cases[0].resourcesHash,
      })),
      pilotReceiptHashes: [],
    },
  };
  const evaluation = new api.RuntimeEvaluationAuthority(store, artifacts),
    packHash = evaluation.pack(pack);
  evaluation.start({
    id: pack.id,
    packHash,
    baselineHash: policies.DIRECT,
    candidateHashes: [policies.DISCOVER],
    protocolHash: protocol.hash,
    maxCalls: limits.httpCalls - design.carryBudget.httpCalls,
    deadline: Date.now() + 3600000,
  });
  const slots = evaluation.slots(pack.id);
  const tasks = frozen.tasks.map((t) => ({
    ...t,
    slotId: slots.find(
      (s) =>
        s.caseId === t.caseId && s.policyHash === t.policyHash && s.repetition === t.repetition,
    ).id,
  }));
  return { packHash, tasks, experimentId: pack.id };
}

function campaignDesign(source, policies, carryBudget, profile, limits) {
  return {
    kind: 'lifecycle-matched-pilot-v1',
    limits,
    carryBudget,
    order: 'AB/BA within each family',
    sourceIdentity: source.identity,
    sourceSchemaVersion: source.schemaVersion,
    sourceEndpoint: source.api.endpoint,
    policies,
    goldIsolation: 'evaluator-only',
    goalClarification:
      'source-conflict names the JSON key planned explicitly; gold unchanged before any generated quality sample',
    overrides: {
      endpoint: EXPERIMENT_ENDPOINT,
      parameters: { thinking: 'disabled', reasoningEffort: 'low' },
      maxOutputTokens: limits.outputTokens,
      nativeTools: true,
    },
    pricing: {
      source: 'https://api-docs.deepseek.com/quick_start/pricing/',
      frozenBy: 'root L5-ACCEPTANCE.md, 2026-11-12',
      unit: 'USD per million native tokens',
      inputMiss: 0.3,
      inputHit: 0.006,
      output: 1.2,
      accounting:
        'peak tariff estimate, not vendor invoice; unknown usage retains conservative reservation',
    },
    limitations: [
      ...(profile === STRICT_OUTPUT_DEVELOPMENT
        ? [
            'All eight samples are DEVELOPMENT; no P09 confirmation or default promotion',
            'Separately authorized new activity with 24 HTTP/$1 limits; previous L5 23 HTTP and 114848 microUSD exposure remain preserved separately',
          ]
        : []),
      'Public authored two-family pilot, not a quality superiority claim',
      'No automatic H01/H17 closure or default promotion',
      'Model-selected tool surface strategy only; no old-wrapper wire rewriting',
    ],
  };
}

async function preflightProtocol(api, dataDir) {
  const protocol = await api.runEvaluationProtocol(dataDir, {
    cwd: resolve('.'),
    checks: [
      {
        name: 'lifecycle-harness-entry-preflight',
        command: process.execPath,
        args: [
          '--input-type=module',
          '-e',
          'const x=await import("./dist/packages/control/src/evaluation-host.js");if(typeof x.runRuntimeEvaluationTrial!=="function")process.exit(1)',
        ],
      },
    ],
  });
  if (protocol.record.checks.some((c) => c.exitCode !== 0))
    throw Error('HARNESS_ENTRY_PREFLIGHT_FAILED');
  return protocol;
}

/** Preparation never reads the vault or sends a request; all gold stays in the separate evaluator. */
export async function prepareHarness(options, suppliedApi) {
  const profile = options.profile ?? 'lifecycle-real-pilot-v1',
    limits = harnessLimits(profile);
  if (profile === STRICT_OUTPUT_DEVELOPMENT && options.carry)
    throw Error('HARNESS_DEVELOPMENT_CARRY_UNSUPPORTED');
  const api = suppliedApi ?? (await loadHarnessApi());
  const output = resolve(options.output),
    sourceDataDir = resolve(options.sourceDataDir);
  const rel = relative(sourceDataDir, output);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) || existsSync(output))
    throw Error('HARNESS_NEW_ISOLATED_OUTPUT_REQUIRED');
  const source = readResourceSource(sourceDataDir, options.modelId),
    dataDir = join(output, 'runtime'),
    carryBudget = readCarryBudget(options.carry);
  mkdirSync(output, { recursive: true });
  const protocol = await preflightProtocol(api, dataDir);
  const store = new api.Store(dataDir),
    artifacts = new api.ArtifactStore(dataDir),
    owner = { id: randomUUID(), epoch: 0 };
  try {
    owner.epoch = store.claimOwner(owner.id, Date.now(), 60000);
    const resources = configure(api, store, artifacts, source, limits),
      definitions = taskDefinitions(profile);
    if (profile === STRICT_OUTPUT_DEVELOPMENT) definitions.push(reservedDevelopmentDefinition());
    const authority = new api.HarnessPolicyAuthority(store, artifacts),
      baselineHash = authority.baseline('SINGLE').hash;
    const seed = openTask(
      api,
      store,
      artifacts,
      owner,
      resources,
      definitions[0],
      undefined,
      limits,
    );
    const v6 = authority.list().find((p) => p.manifest.version === 6).manifest;
    // This unexecuted seed publishes the existing v6 format; it is not an extra trial or model call.
    const policies = Object.fromEntries(
      ['DIRECT', 'DISCOVER'].map((arm) => [
        arm,
        authority.publish({
          ...v6,
          name: 'Lifecycle matched tool surface ' + arm,
          manager: { ...v6.manager, enabled: false },
          memoryLearning: { ...v6.memoryLearning, discovery: 'OFF', consolidation: 'OFF' },
          toolSurface: { mode: arm, coreTools: [] },
        }).hash,
      ]),
    );
    const frozen = freezeTasks(
      api,
      store,
      artifacts,
      owner,
      resources,
      definitions,
      policies,
      limits,
    );
    const design = campaignDesign(source, policies, carryBudget, profile, limits);
    const {
      packHash,
      tasks: authorityTasks,
      experimentId,
    } = registerExperiment(api, store, artifacts, {
      frozen,
      design,
      policies,
      baselineHash,
      protocol,
      profile,
      limits,
    });
    const tasks =
      profile === STRICT_OUTPUT_DEVELOPMENT
        ? authorityTasks.filter((t) => t.split === 'DEVELOPMENT')
        : authorityTasks;
    const body = {
      version: 1,
      profile,
      runnerIdentity: runnerIdentity(),
      carryBudget,
      experimentEndpoint: EXPERIMENT_ENDPOINT,
      output,
      dataDir,
      sourceDataDir,
      sourceIdentity: source.identity,
      modelId: source.model.id,
      model: source.model.model,
      apiId: source.api.id,
      apiRevision: source.api.revision,
      credentialGeneration: source.api.credentialGeneration,
      quotaGroupId: source.api.quotaGroupId,
      endpointOrigin: new URL(source.api.endpoint).origin,
      inputTokenCeiling: limits.requestBytes,
      sourceCapabilities: source.model.capabilities,
      experimentId,
      packHash,
      buildHash: protocol.record.buildHash,
      protocolHash: protocol.hash,
      tasks,
      ...(profile === STRICT_OUTPUT_DEVELOPMENT
        ? { unexecutedReservedTrials: authorityTasks.filter((t) => t.split === 'CONFIRMATION') }
        : {}),
      design,
      unexecutedSeedTaskId: seed.taskId,
      providerCalls: 0,
      preparedAt: new Date().toISOString(),
    };
    const plan = { ...body, planHash: hash(body) };
    writeJson(join(output, 'preregistration.json'), plan);
    return plan;
  } finally {
    if (owner.epoch) store.releaseOwner(owner.id, owner.epoch);
    store.close();
    artifacts.close();
  }
}
