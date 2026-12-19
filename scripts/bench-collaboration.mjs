import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  prepareTaskSuite,
  runTaskSuite,
} from '../dist/packages/control/src/evaluation-task-suite.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { ModelResourceAuthority } from '../dist/packages/kernel/src/model-resources.js';
import { runEvaluationProtocol } from '../dist/packages/kernel/src/evaluation-protocol.js';
import { ArtifactStore, openStore } from '../dist/packages/storage/src/index.js';
import { offlineResponder } from './bench-collaboration-offline.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const string = { type: 'string' };
const recipes = ['CURRENT', 'CONDITIONAL_RULES'];
const modes = ['SINGLE', 'ULTRA'];
const outputLimit = 2048;
const endpoint = 'https://api.openai.com/v1';
const digest = (data) => createHash('sha256').update(data).digest('hex');

function configure(directory, model, worker, live) {
  const db = openStore(directory);
  const artifacts = new ArtifactStore(directory);
  try {
    const resources = new ModelResourceAuthority(db, artifacts);
    resources.saveApi(
      {
        version: 2,
        id: 'bench',
        label: 'Benchmark',
        revision: 1,
        provider: 'openai',
        endpoint: live ? endpoint : 'https://offline.invalid/v1',
        credentialRef: randomUUID(),
        credentialGeneration: 1,
        quotaGroupId: 'bench',
        quota: { concurrency: 2 },
        enabled: true,
        deleted: false,
      },
      null,
    );
    for (const [id, name] of [
      ['primary', model],
      ['auxiliary', worker],
    ]) {
      if (!name) continue;
      resources.saveModel({
        id,
        apiConnectionId: 'bench',
        model: name,
        maxOutputTokens: outputLimit,
        capabilities: { contextTokens: 128000, structuredText: true, nativeTools: false },
      });
      for (const role of id === 'primary' ? ['COMMANDER', 'LARGE_EXECUTOR'] : ['SMALL_EXECUTOR']) {
        resources.savePool({
          role,
          expectedRevision: 0,
          members: [{ modelEntryId: id }],
          defaultModelEntryId: id,
        });
      }
    }
    resources.savePreferences({
      expectedRevision: 0,
      contextManagement: false,
      autoReasoning: false,
      reasoning: { mode: 'OFF', maxDiscussionRounds: 1 },
      workspaceEdits: false,
    });
  } finally {
    db.close();
    artifacts.close();
  }
}

// Keep both policies separate. Unknown outcomes stay in the planned denominator.
export function comparePairs(rows) {
  assert(
    rows.length && new Set(rows.map((row) => row.policy)).size === 1,
    'Compare one policy at a time',
  );
  const cards = [...new Set(rows.map((row) => row.card))];
  const pairs = cards.map((card) => {
    const matched = rows.filter((row) => row.card === card);
    const [single, ultra] = modes.map((mode) => matched.find((row) => row.mode === mode));
    assert(matched.length === 2 && single && ultra, 'Every card needs both architectures');
    assert(single.policy === ultra.policy && single.split === ultra.split, 'Mismatched pair');
    const scored = [single, ultra].every(
      (arm) => ['PASS', 'FAIL'].includes(arm.status) && arm.accounting === 'COMPLETE',
    );
    return {
      card,
      split: single.split,
      delta: scored ? Number(ultra.status === 'PASS') - Number(single.status === 'PASS') : null,
    };
  });
  const unresolved = pairs.filter((pair) => pair.delta === null).length;
  const wins = pairs.filter((pair) => pair.delta === 1).length;
  const losses = pairs.filter((pair) => pair.delta === -1).length;
  const perMode = Object.fromEntries(
    modes.map((mode) => {
      const arm = rows.filter((row) => row.mode === mode);
      const sum = (key) => arm.reduce((value, row) => value + (row[key] ?? 0), 0);
      const passed = arm.filter(
        (row) => row.status === 'PASS' && row.accounting === 'COMPLETE',
      ).length;
      return [
        mode,
        {
          planned: arm.length,
          passed,
          passRate: passed / arm.length,
          delegated: arm.filter((row) => row.workerCalls > 0).length,
          recordedModelCalls: sum('modelCalls'),
          recordedWorkerCalls: sum('workerCalls'),
          recordedElapsedMs: sum('elapsedMs'),
        },
      ];
    }),
  );
  return {
    ...perMode,
    ultraWins: wins,
    ultraLosses: losses,
    ties: cards.length - unresolved - wins - losses,
    unresolved,
    ultraMinusSingle: unresolved ? null : (wins - losses) / cards.length,
    pairs,
  };
}

function actualTokens(models) {
  if (
    !models.length ||
    models.some(
      ({ nativeUsage }) =>
        !Number.isSafeInteger(nativeUsage?.input_tokens) ||
        !Number.isSafeInteger(nativeUsage?.output_tokens),
    )
  )
    return null;
  return {
    input: models.reduce((sum, m) => sum + m.nativeUsage.input_tokens, 0),
    output: models.reduce((sum, m) => sum + m.nativeUsage.output_tokens, 0),
  };
}

function collect(directory, suite, output, calls, live) {
  const artifacts = new ArtifactStore(directory);
  try {
    return suite.tasks.map((task) => {
      const info = {
        card: task.cardId,
        split: task.split,
        mode: task.architecture,
        policy: task.recipe,
      };
      const outcome = output.outcomes.find(
        (o) => o.caseId === task.caseId && o.policyHash === task.policyHash,
      );
      if (!outcome) return { ...info, status: 'NOT_STARTED', accounting: null };
      const receipt = JSON.parse(artifacts.read(outcome.receiptHash).toString('utf8'));
      assert.equal(receipt.trial.taskId, task.taskId);
      assert.equal(receipt.trial.callLimit, calls);
      assert(outcome.cost.modelCalls + outcome.cost.verificationCalls <= calls);
      const models = receipt.models;
      const workerCalls =
        task.architecture === 'ULTRA'
          ? models.filter((m) => m.roleFacts.role === 'EXECUTOR').length
          : 0;
      return {
        ...info,
        status: outcome.status,
        accounting: outcome.accountingStatus,
        terminalReason: outcome.terminalReason,
        receiptHash: outcome.receiptHash,
        modelCalls: outcome.cost.modelCalls,
        verificationCalls: outcome.cost.verificationCalls,
        workerCalls,
        models: [...new Set(models.map((m) => m.binding.model))],
        elapsedMs: outcome.cost.elapsedMs,
        tools: receipt.toolReceipts.length,
        nativeTokens:
          live && models.length === outcome.cost.modelCalls ? actualTokens(models) : null,
      };
    });
  } finally {
    artifacts.close();
  }
}

async function benchmark(args) {
  const { values: flags } = parseArgs({
    args,
    options: {
      live: { type: 'boolean' },
      model: string,
      'worker-model': string,
      'max-total-calls': string,
      'calls-per-task': string,
      'elapsed-ms': string,
      out: string,
    },
  });
  const live = flags.live === true;
  const model = live ? flags.model?.trim() : 'offline-main';
  const worker = live ? flags['worker-model']?.trim() : 'offline-worker';
  const calls = Number(flags['calls-per-task'] ?? 12);
  const elapsedMs = Number(flags['elapsed-ms'] ?? 120000);
  assert(
    Number.isSafeInteger(calls) && calls >= 10 && calls <= 100,
    'Use 10 to 100 calls per task',
  );
  assert(
    Number.isSafeInteger(elapsedMs) && elapsedMs >= 10000 && elapsedMs <= 600000,
    'Use 10000 to 600000 ms per task',
  );
  if (flags.out) assert(!existsSync(resolve(flags.out)), 'Choose a new output filename');
  if (!live)
    assert(!flags.model && !flags['worker-model'], 'Model selection requires explicit --live');
  const json = readFileSync(join(root, 'evals/collaboration/cards.json'), 'utf8');
  const cards = JSON.parse(json).map((card) => ({
    ...card,
    source: 'Horae public collaboration pilot',
    goal:
      'Read task-input.json with objects.read. ' +
      card.goal +
      ' Put exactly that JSON in candidate.message, without Markdown.',
    budget: { calls, elapsedMs },
  }));
  const planned = cards.length * modes.length * recipes.length;
  const maxCalls = planned * calls;
  if (live) {
    assert(
      model && (!worker || worker !== model),
      'Specify --model and optionally a distinct --worker-model',
    );
    assert(
      Number(flags['max-total-calls']) === maxCalls,
      'A live run requires --max-total-calls ' + maxCalls,
    );
    assert(
      process.env.HORAE_COLLABORATION_BENCH_KEY?.trim(),
      'Set HORAE_COLLABORATION_BENCH_KEY explicitly',
    );
  }
  const directory = mkdtempSync(join(tmpdir(), 'horae-collaboration-bench-'));
  let client;
  try {
    configure(directory, model, worker, live);
    const protocol = await runEvaluationProtocol(directory, {
      cwd: root,
      checks: [
        {
          name: 'suite-preflight',
          command: process.execPath,
          args: ['--check', 'dist/packages/control/src/evaluation-task-suite.js'],
        },
      ],
    });
    assert.equal(protocol.record.checks[0].exitCode, 0);
    const suite = prepareTaskSuite(directory, cards, {
      mode: 'DUAL',
      id: 'collaboration-pilot',
      maxCalls,
      deadline: Date.now() + planned * elapsedMs + 60000,
      protocolHash: protocol.hash,
    });
    assert.equal(suite.tasks.length, planned);
    // Alternate first architecture per card. The evaluation host enforces split ordering.
    suite.tasks = cards.flatMap((card, index) =>
      recipes.flatMap((recipe) => {
        const pair = suite.tasks.filter(
          (task) => task.cardId === card.id && task.recipe === recipe,
        );
        assert.deepEqual(
          pair.map((t) => t.architecture),
          modes,
        );
        return index % 2 ? pair.reverse() : pair;
      }),
    );
    const offline = live ? null : offlineResponder();
    let requests = 0,
      externalRequests = 0;
    let transportError;
    client = await KernelClient.open(directory);
    const output = await runTaskSuite(client, directory, suite, {
      credential: () => ({
        apiKey: live ? process.env.HORAE_COLLABORATION_BENCH_KEY : 'BENCHMARK_NO_NETWORK_KEY',
        lease: { apiConnectionId: 'bench', credentialGeneration: 1, quotaGroupId: 'bench' },
      }),
      requestTimeoutMs: elapsedMs,
      fetch: async (url, init) => {
        try {
          assert(++requests <= maxCalls, 'Campaign limit exceeded');
          const body = JSON.parse(String(init.body));
          const match = body.input.match(/BEGIN_(TASK|CLUSTER)_PACKET\n([\s\S]*?)\nEND_\1_PACKET/);
          assert(match, 'Unrecognized model request');
          const packet = JSON.parse(match[2]);
          const task = suite.tasks.find((item) => item.taskId === packet.taskId);
          assert(task, 'Unknown trial request');
          assert(
            !suite.pack.cases.some((item) => body.input.includes(item.expectedHash)),
            'Scoring reference exposed',
          );
          if (!packet.scopeId) assert.equal(body.model, model);
          if (offline) return offline(body.model, packet);
          assert.equal(String(url), endpoint + '/responses');
          ++externalRequests;
          return await globalThis.fetch(url, { ...init, redirect: 'error' });
        } catch (error) {
          transportError ??= error;
          throw error;
        }
      },
    });
    if (!live && transportError) throw transportError;
    const rows = collect(directory, suite, output, calls, live);
    const report = {
      evidence: live ? 'LIVE_PILOT' : 'SCRIPTED_OFFLINE_ONLY',
      model,
      optionalWorkerModel: worker ?? null,
      planned,
      maxCalls,
      budgetPerArm: { calls, elapsedMs, maxOutputTokens: outputLimit },
      cardsHash: digest(json),
      buildHash: protocol.record.buildHash,
      packHash: suite.packHash,
      externalRequests,
      sdkRequests: requests,
      protocolVerified: !!output.result?.report?.protocolVerified,
      primaryPolicy: 'CURRENT',
      comparisons: Object.fromEntries(
        recipes.map((recipe) => [
          recipe,
          comparePairs(rows.filter((row) => row.policy === recipe)),
        ]),
      ),
      rows,
    };
    const text = JSON.stringify(report, null, 2) + '\n';
    if (flags.out) writeFileSync(resolve(flags.out), text, { flag: 'wx' });
    process.stdout.write(text);
    if (
      transportError ||
      !report.protocolVerified ||
      rows.some(
        (r) =>
          r.accounting !== 'COMPLETE' ||
          !['PASS', 'FAIL'].includes(r.status) ||
          (!live && (r.status !== 'PASS' || (r.mode === 'ULTRA' && !r.workerCalls))),
      )
    )
      process.exitCode = 1;
  } finally {
    await client?.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-collaboration-bench-')
    )
      throw Error('Unexpected temporary path');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await benchmark(process.argv.slice(2));
