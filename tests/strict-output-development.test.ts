import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import {
  DEVELOPMENT_LIMITS,
  LIMITS,
  STRICT_OUTPUT_DEVELOPMENT,
  harnessLimits,
  hash,
  runnerIdentity,
  taskDefinitions,
  EXPERIMENT_ENDPOINT,
} from '../tools/lifecycle-harness-common.mjs';
import { prepareHarness } from '../tools/lifecycle-harness-plan.mjs';
import { verifyExecutionGate } from '../tools/lifecycle-harness-run.mjs';
import { HarnessBudget, summarize } from '../tools/lifecycle-harness-budget.mjs';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    if (
      dirname(resolve(folder)) !== resolve(tmpdir()) ||
      !basename(folder).startsWith('horae-strict-dev-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function plan() {
  return {
    profile: STRICT_OUTPUT_DEVELOPMENT,
    inputTokenCeiling: 262144,
    endpointOrigin: 'https://api.deepseek.com',
    experimentEndpoint: EXPERIMENT_ENDPOINT,
    model: 'deepseek-flash',
    runnerIdentity: runnerIdentity(),
    tasks: Array.from({ length: 8 }, (_, index) => ({
      taskId: 't-' + index,
      trialId: 't-' + index,
      architecture: 'SINGLE',
      arm: index % 2 ? 'DISCOVER' : 'DIRECT',
      split: 'DEVELOPMENT',
    })),
    design: { limits: DEVELOPMENT_LIMITS, limitations: ['Development only'] },
  };
}
const authorize = (body: ReturnType<typeof plan>) => ({ ...body, planHash: hash(body) });
const body = JSON.stringify({
  model: 'deepseek-flash',
  max_tokens: 1600,
  stream: true,
  messages: [],
});

it('keeps original pilot limits and definitions while isolating fresh development-only families', () => {
  expect(harnessLimits()).toBe(LIMITS);
  expect(LIMITS.httpCalls).toBe(48);
  expect(LIMITS.budgetMicroUsd).toBe(2000000);
  expect(harnessLimits(STRICT_OUTPUT_DEVELOPMENT)).toBe(DEVELOPMENT_LIMITS);
  expect(DEVELOPMENT_LIMITS.httpCalls).toBe(24);
  expect(DEVELOPMENT_LIMITS.budgetMicroUsd).toBe(1000000);
  expect(Object.isFrozen(DEVELOPMENT_LIMITS)).toBe(true);
  expect(() => harnessLimits('unregistered')).toThrow('HARNESS_PROFILE_UNKNOWN');
  const original = taskDefinitions(),
    development = taskDefinitions(STRICT_OUTPUT_DEVELOPMENT);
  expect(original.map((d) => d.split)).toEqual(['DEVELOPMENT', 'CONFIRMATION']);
  expect(development.every((d) => d.split === 'DEVELOPMENT')).toBe(true);
  expect(development.map((d) => d.family).some((f) => original.some((d) => d.family === f))).toBe(
    false,
  );
  expect(development[0].expected).toEqual({
    nonce: 'strict-output-development-20261112',
    count: 4,
    sum: 157,
  });
  expect(development[1].expected.counterexampleId).toBe('exception');
});

it('rejects dev profiles laundering larger limits or a confirmation label even with a recomputed hash', () => {
  const valid = authorize(plan());
  expect(() => verifyExecutionGate(valid, valid.planHash)).not.toThrow();
  const raised = authorize({ ...plan(), design: { limits: LIMITS, limitations: [] } });
  expect(() => verifyExecutionGate(raised, raised.planHash)).toThrow(
    'HARNESS_EXPLICIT_PLAN_AUTHORIZATION_REQUIRED',
  );
  const confirmation = plan();
  confirmation.tasks[0]!.split = 'CONFIRMATION';
  const relabelled = authorize(confirmation);
  expect(() => verifyExecutionGate(relabelled, relabelled.planHash)).toThrow(
    'HARNESS_EXPLICIT_PLAN_AUTHORIZATION_REQUIRED',
  );
});

it('enforces 24 real transport sends and the $1 unknown-exposure bound before another send', async () => {
  let sent = 0;
  const mock = async () => {
    sent++;
    return new Response('', { status: 200 });
  };
  const budget = new HarnessBudget(plan(), mock);
  for (let trial = 0; trial < 8; trial++) {
    const id = 't-' + trial;
    for (let call = 0; call < 3; call++)
      await budget.fetch(id, EXPERIMENT_ENDPOINT + '/v1/messages', { body });
    budget.reconcile(
      id,
      Array.from({ length: 3 }, () => ({
        operationId: randomUUID(),
        terminal: true,
        hasErrors: false,
        nativeUsage: { input_tokens: 50, output_tokens: 10 },
      })),
    );
  }
  expect(sent).toBe(24);
  await expect(
    budget.fetch('extra', EXPERIMENT_ENDPOINT + '/v1/messages', { body }),
  ).rejects.toThrow('HARNESS_CAMPAIGN_BUDGET_EXHAUSTED');
  expect(sent).toBe(24);
  expect(summarize(plan(), [], budget).money.budgetMicroUsd).toBe(1000000);
  const unknown = new HarnessBudget(plan(), mock);
  for (let index = 0; index < 12; index++)
    await unknown.fetch('u-' + index, EXPERIMENT_ENDPOINT + '/v1/messages', { body });
  expect(unknown.exposure()).toBe(966768);
  await expect(
    unknown.fetch('more', EXPERIMENT_ENDPOINT + '/v1/messages', { body }),
  ).rejects.toThrow('HARNESS_CAMPAIGN_BUDGET_EXHAUSTED');
  expect(unknown.attempts).toHaveLength(12);
});

it('selects eight development slots, leaves four independent reserved slots unexecuted and source schema4 untouched', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'horae-strict-dev-'));
  folders.push(folder);
  const source = join(folder, 'source');
  mkdirSync(source);
  const db = new Database(join(source, 'horae.db'));
  db.exec(
    'CREATE TABLE records(kind TEXT,id TEXT,json TEXT,PRIMARY KEY(kind,id)); PRAGMA user_version=4',
  );
  const put = (kind: string, id: string, value: unknown) =>
    db.prepare('INSERT INTO records VALUES(?,?,?)').run(kind, id, JSON.stringify(value));
  put('resource-api', 'api', {
    version: 2,
    id: 'api',
    revision: 1,
    label: 'Fixture',
    provider: 'anthropic',
    endpoint: EXPERIMENT_ENDPOINT,
    credentialRef: '00000000-0000-4000-8000-000000000001',
    credentialGeneration: 1,
    quotaGroupId: 'api',
    quota: { concurrency: 2 },
    enabled: true,
    deleted: false,
  });
  put('resource-model', 'model', {
    version: 2,
    id: 'model',
    revision: 1,
    label: 'Fixture',
    apiConnectionId: 'api',
    model: 'deepseek-flash',
    parameters: {},
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools: true },
    maxOutputTokens: 8192,
    enabled: true,
    deleted: false,
    verification: 'VERIFIED',
  });
  db.close();
  const before = readFileSync(join(source, 'horae.db'));
  const prepared = await prepareHarness({
    sourceDataDir: source,
    modelId: 'model',
    output: join(folder, 'dev'),
    profile: STRICT_OUTPUT_DEVELOPMENT,
  });
  expect(prepared.tasks).toHaveLength(8);
  expect(prepared.tasks.every((t) => t.split === 'DEVELOPMENT')).toBe(true);
  expect(prepared.unexecutedReservedTrials).toHaveLength(4);
  expect(prepared.unexecutedReservedTrials.every((t) => t.split === 'CONFIRMATION')).toBe(true);
  expect(prepared.design.limits).toEqual(DEVELOPMENT_LIMITS);
  expect(prepared.providerCalls).toBe(0);
  expect(() => verifyExecutionGate(prepared, prepared.planHash)).not.toThrow();
  expect(readFileSync(join(source, 'horae.db'))).toEqual(before);
});
