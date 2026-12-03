import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  harnessLimits,
  STRICT_OUTPUT_DEVELOPMENT,
  hash,
  readResourceSource,
  safeCode,
  writeJson,
  loadHarnessApi,
  runnerIdentity,
  readCarryBudget,
  EXPERIMENT_ENDPOINT,
} from './lifecycle-harness-common.mjs';
import { HarnessBudget, summarize } from './lifecycle-harness-budget.mjs';

export function verifyExecutionGate(plan, authorization) {
  const { planHash, ...body } = plan;
  let limits;
  try {
    limits = harnessLimits(plan.profile);
  } catch {
    throw Error('HARNESS_EXPLICIT_PLAN_AUTHORIZATION_REQUIRED');
  }
  if (
    !authorization ||
    authorization !== planHash ||
    hash(body) !== planHash ||
    hash(plan.runnerIdentity) !== hash(runnerIdentity()) ||
    JSON.stringify(plan.design.limits) !== JSON.stringify(limits) ||
    plan.tasks.length !== limits.trials ||
    new Set(plan.tasks.map((t) => t.taskId)).size !== limits.trials ||
    plan.tasks.some(
      (t) => t.architecture !== 'SINGLE' || !['DIRECT', 'DISCOVER'].includes(t.arm),
    ) ||
    (plan.profile === STRICT_OUTPUT_DEVELOPMENT &&
      plan.tasks.some((t) => t.split !== 'DEVELOPMENT')) ||
    plan.inputTokenCeiling !== limits.requestBytes ||
    plan.model !== 'deepseek-flash' ||
    plan.experimentEndpoint !== EXPERIMENT_ENDPOINT ||
    plan.endpointOrigin !== 'https://api.deepseek.com'
  )
    throw Error('HARNESS_EXPLICIT_PLAN_AUTHORIZATION_REQUIRED');
}

function readTrial(plan, task, outcome) {
  const db = new Database(join(plan.dataDir, 'horae.db'), { readonly: true, fileMustExist: true });
  try {
    const record = (kind, id) => {
      const row = db.prepare('SELECT json FROM records WHERE kind=? AND id=?').get(kind, id);
      return row ? JSON.parse(row.json) : null;
    };
    const receipt = outcome?.receiptHash
      ? record('evaluation-trial-receipt', outcome.receiptHash)
      : null;
    const settled =
      record('evaluation-trial-settled', task.trialId) ??
      record('evaluation-trial-progress', task.trialId);
    const terminal =
      record('evaluation-trial-closed', task.trialId) ??
      record('evaluation-trial-terminal', task.trialId);
    const results = db
      .prepare(
        "SELECT json FROM records WHERE kind='model-result' AND json_extract(json,'$.taskId')=? ORDER BY rowid",
      )
      .all(task.taskId)
      .map((r) => JSON.parse(r.json));
    const executions = db
      .prepare(
        "SELECT json FROM records WHERE kind='model-execution' AND json_extract(json,'$.taskId')=? ORDER BY rowid",
      )
      .all(task.taskId)
      .map((r) => JSON.parse(r.json));
    return {
      receipt:
        receipt ?? (settled ? record('evaluation-trial-receipt', settled.receiptHash) : null),
      terminal,
      grade: outcome?.gradeHash ? record('evaluation-grade', outcome.gradeHash) : null,
      results,
      requests: executions.map((e) => ({
        operationId: e.operationId,
        requestArtifactHash: e.requestArtifactHash,
        contextArtifactHash: e.contextArtifactHash,
      })),
    };
  } finally {
    db.close();
  }
}

export async function resumeOriginalRun(api, client, task) {
  const current = await client.request('control.userTask', { taskId: task.taskId, limit: 1 });
  if (current.run?.id !== task.runId) throw Error('HARNESS_ORIGINAL_RUN_CHANGED');
  if (current.run.state === 'PAUSED') {
    const input = {
      taskId: task.taskId,
      runId: task.runId,
      expectedRevision: current.view.task.revision,
    };
    const original = await client.putArtifact(api.canonicalJson(input));
    await client.request('control.userResume', { id: randomUUID(), hash: original.hash, input });
  }
}

/** Resolve the authority's exact credential lease; ModelAdapterConfig deliberately contains no vault reference. */
export function makeHarnessCredential(plan, sourceApi, client, vault) {
  return async (config) => {
    if (
      config.provider !== sourceApi.provider ||
      config.model !== plan.model ||
      new URL(config.baseUrl).origin !== plan.endpointOrigin ||
      new URL(config.baseUrl).href.replace(/\/$/, '') !==
        (plan.experimentEndpoint ?? EXPERIMENT_ENDPOINT)
    )
      throw Error('HARNESS_CREDENTIAL_SCOPE_MISMATCH');
    const granted = await client.request('resources.command', {
      operation: 'credential',
      input: { connectionId: config.id, revision: config.revision },
    });
    if (
      !granted ||
      granted.credentialRef !== sourceApi.credentialRef ||
      granted.apiConnectionId !== plan.apiId ||
      granted.credentialGeneration !== plan.credentialGeneration ||
      granted.quotaGroupId !== plan.quotaGroupId
    )
      throw Error('HARNESS_CREDENTIAL_SCOPE_MISMATCH');
    const { credentialRef, ...lease } = granted;
    return { apiKey: await vault.get(credentialRef), lease };
  };
}

async function runOne(api, client, plan, task, budget, credential) {
  const startedAt = Date.now();
  let outcome = null,
    failure = null;
  try {
    await resumeOriginalRun(api, client, task);
    outcome = await api.runRuntimeEvaluationTrial(
      client,
      plan.dataDir,
      {
        experimentId: plan.experimentId,
        trial: {
          id: task.trialId,
          experimentId: plan.experimentId,
          caseId: task.caseId,
          taskId: task.taskId,
          runId: task.runId,
          slotId: task.slotId,
          policyHash: task.policyHash,
          checkpointHash: null,
        },
      },
      {
        credential,
        fetch: (input, init) => budget.fetch(task.trialId, input, init),
        requestTimeoutMs: 90000,
        signal: AbortSignal.timeout(harnessLimits(plan.profile).elapsedMs),
      },
    );
  } catch (error) {
    failure = safeCode(error);
    // Preserve authority evidence; never manufacture a receipt or advance UNKNOWN work.
    try {
      await client.request('evaluation.closeTrial', { trialId: task.trialId, reason: failure });
    } catch {}
    try {
      outcome = await client.request('evaluation.settleTrial', {
        experimentId: plan.experimentId,
        trialId: task.trialId,
      });
    } catch {}
  }
  const evidence = readTrial(plan, task, outcome),
    money = budget.reconcile(task.trialId, evidence.results);
  const row = {
    ...task,
    startedAt,
    elapsedMs: Date.now() - startedAt,
    status: outcome?.status ?? 'HARNESS_ERROR',
    grade: evidence.grade?.status ?? null,
    delivery: evidence.terminal?.delivery ?? false,
    reason: failure ?? evidence.terminal?.reason ?? outcome?.terminalReason ?? null,
    userInterventions: evidence.receipt?.burden?.userInterventions ?? null,
    outcome,
    evidence,
    money,
  };
  writeJson(join(plan.output, 'trials', task.trialId + '.json'), row);
  return row;
}

/** This is the only function that may decrypt a credential and send a paid request. */
export async function executeHarness(plan, authorization, suppliedApi) {
  verifyExecutionGate(plan, authorization);
  const limits = harnessLimits(plan.profile);
  if (existsSync(join(plan.output, 'execution-start.json')))
    throw Error('HARNESS_EXECUTION_ALREADY_STARTED');
  const api = suppliedApi ?? (await loadHarnessApi()),
    source = readResourceSource(plan.sourceDataDir, plan.modelId);
  if (hash(readCarryBudget(plan.carryBudget?.file)) !== hash(plan.carryBudget))
    throw Error('HARNESS_CARRY_BUDGET_CHANGED');
  if (source.identity !== plan.sourceIdentity) throw Error('HARNESS_SOURCE_RESOURCES_CHANGED');
  const artifacts = new api.ArtifactStore(plan.dataDir);
  try {
    artifacts.read(plan.packHash);
    if (api.evaluationBuild(artifacts) !== plan.buildHash) throw Error('HARNESS_BUILD_CHANGED');
  } finally {
    artifacts.close();
  }
  mkdirSync(join(plan.output, 'trials'));
  writeJson(join(plan.output, 'execution-start.json'), {
    planHash: plan.planHash,
    at: new Date().toISOString(),
    authorization: 'explicit matching plan hash',
  });
  const vault = new api.CredentialVault(plan.sourceDataDir);
  const budget = new HarnessBudget(plan, globalThis.fetch, (attempt, phase) =>
      writeJson(join(plan.output, 'trials', `http-${attempt.ordinal}-${phase}.json`), attempt),
    ),
    trials = [];
  let client,
    phase = 'DEVELOPMENT',
    report = null,
    failure = null;
  try {
    client = await api.KernelClient.open(plan.dataDir);
    const credential = makeHarnessCredential(plan, source.api, client, vault);
    for (const task of plan.tasks) {
      if (task.split !== phase) {
        await client.request('evaluation.select', {
          id: plan.experimentId,
          candidateHash: plan.design.policies.DISCOVER,
        });
        phase = task.split;
      }
      const row = await runOne(api, client, plan, task, budget, credential);
      trials.push(row);
      writeJson(
        join(plan.output, 'checkpoint-' + trials.length + '.json'),
        summarize(plan, trials, budget),
      );
      if (row.status === 'PENDING' || row.reason === 'HARNESS_CAMPAIGN_BUDGET_EXHAUSTED') break;
    }
    if (
      plan.profile !== STRICT_OUTPUT_DEVELOPMENT &&
      trials.length === limits.trials &&
      !trials.some((t) => t.status === 'PENDING')
    )
      report = await client.request('evaluation.finish', plan.experimentId);
  } catch (error) {
    failure = safeCode(error);
  } finally {
    if (client)
      try {
        await client.close();
      } catch {
        failure ??= 'HARNESS_ACTOR_CLOSE_FAILED';
      }
    const summary = {
      ...summarize(plan, trials, budget),
      report,
      failure,
      completedAt: new Date().toISOString(),
    };
    writeJson(join(plan.output, 'summary.json'), summary);
  }
  return {
    output: plan.output,
    planned: limits.trials,
    recorded: trials.length,
    httpCalls: budget.attempts.length,
    activityHttpCalls: budget.carry().httpCalls + budget.attempts.length,
    failure,
    summaryFile: join(plan.output, 'summary.json'),
  };
}
