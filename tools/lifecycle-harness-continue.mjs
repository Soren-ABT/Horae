import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import {
  hash,
  loadHarnessApi,
  readJson,
  readResourceSource,
  safeCode,
  writeJson,
} from './lifecycle-harness-common.mjs';
import {
  makeHarnessCredential,
  resumeOriginalRun,
  verifyExecutionGate,
} from './lifecycle-harness-run.mjs';
import { HarnessBudget, summarize } from './lifecycle-harness-budget.mjs';

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function fingerprint(directory) {
  const files = [];
  function walk(path) {
    for (const item of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (item.isSymbolicLink()) throw Error('CONTINUATION_LINKED_BUILD');
      const file = join(path, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.name.endsWith('.js'))
        files.push({ path: relative(directory, file).replaceAll('\\', '/'), sha256: sha(file) });
    }
  }
  walk(directory);
  return { hash: hash(files), files };
}
async function loadGrader(directory) {
  const at = (file) => import(pathToFileURL(join(directory, 'packages', file)).href);
  const [storage, runtime, trials] = await Promise.all([
    at('storage/src/index.js'),
    at('kernel/src/runtime-evaluation.js'),
    at('kernel/src/evaluation-trials.js'),
  ]);
  return {
    Store: storage.Store,
    ArtifactStore: storage.ArtifactStore,
    RuntimeEvaluationAuthority: runtime.RuntimeEvaluationAuthority,
    EvaluationTrialAuthority: trials.EvaluationTrialAuthority,
  };
}
export function restoreBudget(plan, original, fetcher = globalThis.fetch, recordAttempt) {
  if (
    original.planHash !== plan.planHash ||
    !Array.isArray(original.http) ||
    !Array.isArray(original.money?.accounting)
  )
    throw Error('CONTINUATION_SUMMARY_MISMATCH');
  const budget = new HarnessBudget(plan, fetcher, recordAttempt);
  budget.attempts = structuredClone(original.http);
  budget.accounting = structuredClone(original.money.accounting);
  if (
    budget.carry().httpCalls + budget.attempts.length !== original.activityHttpCalls ||
    budget.exposure() !== original.money.conservativeExposureMicroUsd
  )
    throw Error('CONTINUATION_BUDGET_MISMATCH');
  return budget;
}
function inspectTrial(plan, task) {
  const db = new Database(join(plan.dataDir, 'horae.db'), { readonly: true, fileMustExist: true });
  try {
    const get = (kind, id) => {
      const row = db.prepare('SELECT json FROM records WHERE kind=? AND id=?').get(kind, id);
      return row ? JSON.parse(row.json) : null;
    };
    const settlement =
      get('evaluation-trial-settled', task.trialId) ??
      get('evaluation-trial-progress', task.trialId);
    return {
      receipt: settlement ? get('evaluation-trial-receipt', settlement.receiptHash) : null,
      terminal: get('evaluation-trial-closed', task.trialId),
      results: db
        .prepare(
          "SELECT json FROM records WHERE kind='model-result' AND json_extract(json,'$.taskId')=? ORDER BY rowid",
        )
        .all(task.taskId)
        .map((r) => JSON.parse(r.json)),
    };
  } finally {
    db.close();
  }
}
function modelFacts(store) {
  const kinds = [
    'operation',
    'model-execution',
    'model-result',
    'user-turn',
    'user-message',
    'evaluation-trial',
    'evaluation-trial-receipt',
    'evaluation-trial-terminal',
    'evaluation-trial-closed',
  ];
  return hash(
    kinds.map((kind) => [
      kind,
      store.db.prepare('SELECT id,json FROM records WHERE kind=? ORDER BY id').all(kind),
    ]),
  );
}
async function regrade(plan, directory, select, finish) {
  const api = await loadGrader(directory),
    store = new api.Store(plan.dataDir),
    artifacts = new api.ArtifactStore(plan.dataDir);
  const owner = randomUUID();
  let epoch;
  try {
    epoch = store.claimOwner(owner, Date.now(), 60000);
    const before = modelFacts(store),
      matrix = store.transaction(() => {
        store.assertOwner(owner, epoch, Date.now());
        const pack = JSON.parse(artifacts.read(plan.packHash).toString('utf8')),
          trials = new api.EvaluationTrialAuthority(store, artifacts),
          runtime = new api.RuntimeEvaluationAuthority(store, artifacts),
          rows = [];
        for (const task of plan.tasks) {
          if (!store.getRecord('evaluation-trial-closed', task.trialId)) continue;
          const receipt = trials.settle(task.trialId);
          if (receipt.accountingStatus !== 'COMPLETE') continue;
          const c = pack.cases.find((c) => c.id === task.caseId),
            grade = trials.gradeResult(receipt.receiptHash, c, true);
          if (grade.checkerVersion !== 'evaluation-semantic-v2')
            throw Error('CONTINUATION_REQUIRES_GRADER_V2');
          const outcome = runtime.settleTrial(plan.experimentId, task.trialId);
          rows.push({
            trialId: task.trialId,
            taskId: task.taskId,
            arm: task.arm,
            caseId: task.caseId,
            repetition: task.repetition,
            receiptHash: receipt.receiptHash,
            outputHash: receipt.outputHash,
            expectedHash: c.expectedHash,
            graderSpecHash: c.graderSpecHash,
            grade,
            outcome,
          });
        }
        if (
          select &&
          store.getRecord('runtime-experiment', plan.experimentId).phase === 'DEVELOPMENT'
        )
          runtime.select(plan.experimentId, plan.design.policies.DISCOVER);
        return {
          rows,
          report:
            finish && rows.length === plan.tasks.length ? runtime.finish(plan.experimentId) : null,
        };
      });
    const after = modelFacts(store);
    if (before !== after) throw Error('CONTINUATION_MODEL_FACTS_CHANGED');
    return { ...matrix, modelFactsBefore: before, modelFactsAfter: after };
  } finally {
    if (epoch) store.releaseOwner(owner, epoch);
    store.close();
    artifacts.close();
  }
}
function provenance(plan, graderDirectory) {
  const sourceFiles = [
    'evaluation-answer.ts',
    'evaluation-grading.ts',
    'evaluation-delivery.ts',
    'evaluation-trials.ts',
    'runtime-evaluation.ts',
  ]
    .map((name) => join('packages/kernel/src', name))
    .filter(existsSync)
    .map((path) => ({ path, sha256: sha(path) }));
  return {
    generationBuildHash: plan.buildHash,
    graderBuild: fingerprint(graderDirectory),
    graderSourceFiles: sourceFiles,
    continuationSource: {
      path: 'tools/lifecycle-harness-continue.mjs',
      sha256: sha('tools/lifecycle-harness-continue.mjs'),
    },
  };
}
async function checkModelBuild(plan) {
  const api = await loadHarnessApi(),
    artifacts = new api.ArtifactStore(plan.dataDir);
  try {
    if (api.evaluationBuild(artifacts) !== plan.buildHash)
      throw Error('CONTINUATION_GENERATION_BUILD_CHANGED');
  } finally {
    artifacts.close();
  }
  return api;
}
function originalFiles(plan, original, summaryPath) {
  return [
    summaryPath,
    ...original.trials.map((t) => join(plan.output, 'trials', t.trialId + '.json')),
  ].map((path) => ({ path, sha256: sha(path) }));
}
async function runRemaining(api, plan, original, directory, budget) {
  const source = readResourceSource(plan.sourceDataDir, plan.modelId);
  if (source.identity !== plan.sourceIdentity) throw Error('CONTINUATION_RESOURCE_SOURCE_CHANGED');
  const client = await api.KernelClient.open(plan.dataDir),
    rows = [];
  try {
    const credential = makeHarnessCredential(
      plan,
      source.api,
      client,
      new api.CredentialVault(plan.sourceDataDir),
    );
    for (const task of plan.tasks.filter(
      (t) => !original.trials.some((r) => r.trialId === t.trialId),
    )) {
      const start = Date.now();
      let outcome = null,
        error = null;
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
            signal: AbortSignal.timeout(180000),
          },
        );
      } catch (e) {
        error = safeCode(e);
        try {
          await client.request('evaluation.closeTrial', { trialId: task.trialId, reason: error });
        } catch {}
        try {
          outcome = await client.request('evaluation.settleTrial', {
            experimentId: plan.experimentId,
            trialId: task.trialId,
          });
        } catch {}
      }
      const evidence = inspectTrial(plan, task),
        money = budget.reconcile(task.trialId, evidence.results),
        row = {
          ...task,
          elapsedMs: Date.now() - start,
          status: outcome?.status ?? 'HARNESS_ERROR',
          grade: outcome?.gradingStatus ?? null,
          delivery: evidence.terminal?.delivery ?? false,
          reason: error ?? evidence.terminal?.reason ?? null,
          userInterventions: evidence.receipt?.burden?.userInterventions ?? null,
          outcome,
          evidence,
          money,
        };
      rows.push(row);
      writeJson(join(directory, 'trial-' + task.trialId + '.json'), row);
      writeJson(
        join(directory, 'checkpoint-' + rows.length + '.json'),
        summarize(plan, [...original.trials, ...rows], budget),
      );
      if (evidence.receipt?.accountingStatus !== 'COMPLETE') break;
    }
  } finally {
    await client.close();
  }
  return rows;
}

export async function continueHarness(options) {
  const plan = readJson(options.plan),
    summaryPath = resolve(options.summary),
    original = readJson(summaryPath),
    directory = resolve(options.output),
    graderDirectory = resolve(options.graderDist);
  verifyExecutionGate(plan, options.authorization);
  const api = await checkModelBuild(plan);
  if (options.mode === 'regrade') {
    if (existsSync(directory)) throw Error('CONTINUATION_NEW_DIRECTORY_REQUIRED');
    restoreBudget(plan, original);
    mkdirSync(directory, { recursive: true });
    const proof = provenance(plan, graderDirectory),
      files = originalFiles(plan, original, summaryPath),
      graded = await regrade(plan, graderDirectory, true, false);
    writeJson(join(directory, 'regrade-initial.json'), {
      planHash: plan.planHash,
      summarySha256: sha(summaryPath),
      provenance: proof,
      originalFiles: files,
      ...graded,
    });
    return {
      mode: 'regrade',
      providerRequests: 0,
      graded: graded.rows.length,
      statuses: graded.rows.map((r) => r.grade.status),
      directory,
    };
  }
  if (options.mode !== 'continue') throw Error('CONTINUATION_MODE_REQUIRED');
  const initial = readJson(join(directory, 'regrade-initial.json'));
  if (
    initial.planHash !== plan.planHash ||
    initial.summarySha256 !== sha(summaryPath) ||
    initial.originalFiles.some((f) => sha(f.path) !== f.sha256) ||
    hash(initial.provenance.graderBuild) !== hash(fingerprint(graderDirectory))
  )
    throw Error('CONTINUATION_PROVENANCE_CHANGED');
  writeJson(join(directory, 'execution-start.json'), {
    planHash: plan.planHash,
    at: new Date().toISOString(),
  });
  const budget = restoreBudget(plan, original, globalThis.fetch, (attempt, phase) =>
    writeJson(join(directory, `http-${attempt.ordinal}-${phase}.json`), attempt),
  );
  let added = [],
    finalGrade = null,
    failure = null;
  try {
    added = await runRemaining(api, plan, original, directory, budget);
    finalGrade = await regrade(plan, graderDirectory, false, true);
  } catch (e) {
    failure = safeCode(e);
  }
  const sourceRows = [...original.trials, ...added],
    all = sourceRows.map((row) => {
      const derived =
        finalGrade?.rows.find((r) => r.trialId === row.trialId) ??
        initial.rows.find((r) => r.trialId === row.trialId);
      return derived
        ? {
            ...row,
            originalHarnessStatus: row.status,
            originalHarnessReason: row.reason,
            status: derived.outcome.status,
            grade: derived.grade.status,
            reason: derived.grade.dimensions
              .filter((d) => d.status !== 'PASS')
              .map((d) => d.reason)
              .join('; '),
            derivedGradeHash: derived.grade.hash,
            checkerVersion: derived.grade.checkerVersion,
          }
        : row;
    });
  const result = {
    ...summarize(plan, all, budget),
    failure,
    provenance: initial.provenance,
    originalSummarySha256: sha(summaryPath),
    originalFiles: initial.originalFiles,
    derivedGrades: finalGrade ?? initial,
    originalFilesUnchanged: initial.originalFiles.every((f) => sha(f.path) === f.sha256),
    note: 'Original generation build, task/slot/receipt/output/gold retained. Only unseen slots generated; grading v2 is separately provenanced.',
  };
  writeJson(join(directory, 'continuation-summary.json'), result);
  return {
    mode: 'continue',
    observed: all.length,
    currentCampaignHttp: budget.attempts.length,
    activityHttpCalls: result.activityHttpCalls,
    failure,
    summaryFile: join(directory, 'continuation-summary.json'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const flags = new Map();
    for (let i = 2; i < process.argv.length; i += 2) {
      if (!process.argv[i + 1] || flags.has(process.argv[i])) throw Error('CONTINUATION_ARGUMENTS');
      flags.set(process.argv[i], process.argv[i + 1]);
    }
    if (flags.size !== 6) throw Error('CONTINUATION_ARGUMENTS');
    console.log(
      JSON.stringify(
        await continueHarness({
          mode: flags.get('--mode'),
          plan: flags.get('--plan'),
          summary: flags.get('--summary'),
          graderDist: flags.get('--grader-dist'),
          output: flags.get('--output'),
          authorization: flags.get('--authorize'),
        }),
      ),
    );
  } catch (e) {
    console.error(JSON.stringify({ code: safeCode(e) }));
    process.exitCode = 1;
  }
}
