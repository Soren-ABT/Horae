import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { command, KernelClient } from '../dist/packages/kernel/src/index.js';
import {
  canonicalJson,
  CommandSchema,
  ModelResultSchema,
} from '../packages/contracts/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { openStore, StreamSpool } from '../packages/storage/src/index.js';
import { taskPacks } from '../packages/verification/src/index.js';
import type { TaskView, ModelPrepared, ModelReleased } from '../packages/kernel/src/engine.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-model-ledger-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function price() {
  const rate = (numerator: number) => ({ numerator, denominator: 1 });
  return {
    id: 'synthetic',
    revision: 1,
    provider: 'openai',
    model: 'test-model',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate(1_000_000),
      cachedInput: rate(1_000_000),
      output: rate(2_000_000),
      cacheWriteShort: rate(1_000_000),
      cacheWriteLong: rate(1_000_000),
    },
    fixedRequestMicroUsd: 0,
    inputTokenCeiling: 100,
    outputTokenCeiling: 10,
    provenance: { kind: 'test-fixture', reference: 'synthetic, no API pricing claim' },
  };
}
function owned(view: TaskView) {
  return { taskId: view.task.id, ownerEpoch: view.task.ownerEpoch };
}
function versioned(view: TaskView) {
  return { ...owned(view), expectedRevision: view.task.revision };
}
async function setup(budget = 1000) {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-model-ledger-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const pricing = price();
  const priceHash = estimateReservation(pricing).profileHash;
  const connection = {
    id: 'connection',
    label: 'Synthetic connection',
    provider: 'openai',
    model: 'test-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  };
  await client.request('connection.save', { record: connection, expectedRevision: null });
  const create = {
    taskId: randomUUID(),
    title: 'Controlled model certificate',
    mode: 'reasoning',
    budgetLimit: budget,
    budgetUnit: 'microUSD',
    criteria: taskPacks.reasoning.criteria,
    allowedCapabilities: ['model.generate'],
    modelBinding: {
      provider: 'openai',
      model: 'test-model',
      revision: 1,
      connectionId: connection.id,
      connectionRevision: 1,
      endpoint: 'https://api.openai.com/v1',
      adapterProfile: 'text-single-standard-no-tools-v1',
      priceProfileId: pricing.id,
      priceProfileRevision: 1,
      priceProfileHash: priceHash,
    },
  };
  const view = await client.command(command('task.create', create));
  const operationId =
    'model-' +
    createHash('sha256')
      .update(
        canonicalJson({
          taskId: view.task.id,
          inputVersion: 1,
          contractVersion: 1,
          turnKey: 'initial',
        }),
      )
      .digest('hex');
  const manifest = {
    version: 1,
    kind: 'reasoning-certificate-request',
    taskId: view.task.id,
    inputVersion: 1,
    contractVersion: 1,
    logicalTurnId: 'initial',
    connectionId: connection.id,
    connectionRevision: 1,
    priceProfileHash: priceHash,
    request: {
      prompt: 'Produce the finite proof certificate for sum 1..n. Return JSON.',
      maxOutputTokens: 10,
    },
  };
  const request = await client.putArtifact(canonicalJson(manifest));
  const prepare = {
    id: randomUUID(),
    ...versioned(view),
    operationId,
    turnKey: 'initial',
    connectionId: connection.id,
    connectionRevision: 1,
    requestArtifactHash: request.hash,
    priceProfile: pricing,
    expectedPriceProfileHash: priceHash,
    maxOutputTokens: 10,
  };
  return { client, dataDir, create, view, connection, prepare, manifest };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function admitted(env: Setup) {
  return env.client.request<ModelPrepared>('model.prepare', env.prepare);
}
async function released(env: Setup, view: TaskView) {
  return env.client.request<ModelReleased>('model.release', {
    id: randomUUID(),
    ...owned(view),
    operationId: env.prepare.operationId,
  });
}
function events(
  usage: unknown = {
    input_tokens: 10,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 4,
    output_tokens_details: { reasoning_tokens: 1 },
    total_tokens: 14,
  },
  text = taskPacks.reasoning.validArtifact,
  model = 'test-model',
) {
  return [
    {
      type: 'native',
      provider: 'openai',
      raw: {
        type: 'response.completed',
        response: {
          id: 'response-id',
          status: 'completed',
          model,
          service_tier: 'default',
          usage,
          output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        },
      },
    },
  ];
}
function spool(
  env: Setup,
  items: unknown[],
  state: 'completed' | 'partial' | 'error' = 'completed',
  badHeader = false,
) {
  const writer = StreamSpool.create(env.dataDir, env.prepare.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  writer.append({
    type: 'model-request',
    version: 1,
    operationId: env.prepare.operationId,
    taskId: env.view.task.id,
    requestArtifactHash: badHeader ? 'a'.repeat(64) : env.prepare.requestArtifactHash,
    priceProfileHash: env.prepare.expectedPriceProfileHash,
  });
  for (const item of items) writer.append(item as any);
  return writer.seal({ state }).artifact!.hash;
}
async function result(env: Setup, view: TaskView, streamArtifactHash: string, extra: object = {}) {
  return env.client.request<TaskView>('model.result', {
    id: randomUUID(),
    ...owned(view),
    operationId: env.prepare.operationId,
    streamArtifactHash,
    ...extra,
  });
}

describe('frozen real model contracts and ledger signoff', () => {
  it('requires explicit monetary units without reinterpreting legacy mock budgets', async () => {
    const env = await setup();
    expect(
      CommandSchema.safeParse(command('task.create', { ...env.create, budgetUnit: undefined }))
        .success,
    ).toBe(false);
    expect(
      CommandSchema.safeParse(
        command('task.create', {
          ...env.create,
          modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
        }),
      ).success,
    ).toBe(false);
    expect(
      CommandSchema.safeParse(
        command('task.create', {
          ...env.create,
          budgetUnit: undefined,
          modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
        }),
      ).success,
    ).toBe(true);
    expect(
      ModelResultSchema.safeParse({
        id: 'id',
        ...owned(env.view),
        operationId: env.prepare.operationId,
        streamArtifactHash: 'a'.repeat(64),
        actualCost: 0,
        status: 'PASS',
      }).success,
    ).toBe(false);
    for (const endpoint of [
      'https://api.openai.com/v1?key=secret',
      'https://user:secret@api.openai.com',
      'https://localhost',
      'not-a-url',
    ]) {
      expect(
        CommandSchema.safeParse(
          command('task.create', {
            ...env.create,
            modelBinding: { ...env.create.modelBinding, endpoint },
          }),
        ).success,
      ).toBe(false);
    }
  });
  it('deduplicates logical preparation and gives exactly one release grant', async () => {
    const env = await setup();
    const first = await admitted(env);
    expect(first.view.budget.reserved).toBe(120);
    expect(first.view.operations[0]).toMatchObject({
      replayPolicy: 'NEVER',
      capability: 'model.generate',
    });
    expect(await admitted(env)).toEqual(first);
    const second = await env.client.request<ModelPrepared>('model.prepare', {
      ...env.prepare,
      id: randomUUID(),
      expectedRevision: first.view.task.revision,
    });
    expect(second.view.operations).toHaveLength(1);
    const release = {
      id: 'single-release',
      ...owned(second.view),
      operationId: env.prepare.operationId,
    };
    expect((await env.client.request<ModelReleased>('model.release', release)).released).toBe(true);
    expect((await env.client.request<ModelReleased>('model.release', release)).released).toBe(
      false,
    );
    expect((await released(env, second.view)).released).toBe(false);
    expect((await env.client.view(env.view.task.id)).budget.reserved).toBe(120);
  });
  it('rejects changed request/price/turn identity and never exposes a public model settlement bypass', async () => {
    const env = await setup();
    await expect(
      env.client.request('model.prepare', {
        ...env.prepare,
        expectedPriceProfileHash: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' });
    await expect(
      env.client.request('model.prepare', { ...env.prepare, operationId: 'other' }),
    ).rejects.toMatchObject({ code: 'INVALID_TURN_ID' });
    await expect(
      env.client.command(
        command('operation.admit', {
          ...versioned(env.view),
          operationId: 'bypass',
          capability: 'model.generate',
          resourceKey: 'model',
          reserve: 0,
          arguments: {},
          replayPolicy: 'IDEMPOTENT',
        }),
      ),
    ).rejects.toMatchObject({ code: 'TRUSTED_MODEL_PATH_REQUIRED' });
    const prepared = await admitted(env);
    await expect(
      env.client.command(
        command('operation.dispatch', {
          ...owned(prepared.view),
          operationId: env.prepare.operationId,
        }),
      ),
    ).rejects.toMatchObject({ code: 'TRUSTED_MODEL_PATH_REQUIRED' });
    await released(env, prepared.view);
    await expect(
      env.client.command(
        command('operation.settle', {
          ...owned(prepared.view),
          operationId: env.prepare.operationId,
          outcome: 'SUCCEEDED',
          actualCost: 0,
        }),
      ),
    ).rejects.toMatchObject({ code: 'TRUSTED_MODEL_PATH_REQUIRED' });
    const changed = await env.client.putArtifact(
      canonicalJson({
        ...env.manifest,
        request: { ...env.manifest.request, prompt: 'Changed input' },
      }),
    );
    await expect(
      env.client.request('model.prepare', { ...env.prepare, requestArtifactHash: changed.hash }),
    ).rejects.toMatchObject({ code: 'ID_CONFLICT' });
  });
  it('denies budget before creating an operation and requires current connection revision at release', async () => {
    const low = await setup(119);
    const denied = await admitted(low);
    expect(denied.execution).toBeNull();
    expect(denied.view.task.status).toBe('BUDGET_EXHAUSTED');
    expect(denied.view.operations).toEqual([]);
    const env = await setup();
    const prepared = await admitted(env);
    await env.client.request('connection.save', {
      record: { ...env.connection, revision: 2, label: 'Edited' },
      expectedRevision: 1,
    });
    await expect(released(env, prepared.view)).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
    expect((await env.client.view(env.view.task.id)).operations[0]!.status).toBe('ADMITTED');
  });
  it('rechecks authorization and immutable request bytes before release', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    const revoked = await env.client.command(
      command('task.authorize', { ...versioned(prepared.view), allowedCapabilities: [] }),
    );
    await expect(released(env, revoked)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const enabled = await env.client.command(
      command('task.authorize', { ...versioned(revoked), allowedCapabilities: ['model.generate'] }),
    );
    writeFileSync(
      join(env.dataDir, 'artifacts', env.prepare.requestArtifactHash),
      'corrupt request',
    );
    await expect(released(env, enabled)).rejects.toThrow('ARTIFACT_CORRUPT');
  });
  it('derives actual cost and candidate from native evidence, then uses independent existing checkers', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const stream = spool(env, events());
    const input = {
      id: 'signoff',
      ...owned(prepared.view),
      operationId: env.prepare.operationId,
      streamArtifactHash: stream,
    };
    let view = await env.client.request<TaskView>('model.result', input);
    expect(view.budget).toMatchObject({ spent: 18, reserved: 0, unknown: 0 });
    expect(view.task.status).toBe('VERIFYING');
    expect(view.evidence).toEqual([]);
    expect(await env.client.request('model.result', input)).toEqual(view);
    await env.client.close();
    env.client = await KernelClient.open(env.dataDir);
    clients.push(env.client);
    view = await env.client.view(view.task.id);
    expect(view.task.status).toBe('VERIFYING');
    view = await env.client.command(
      command('evidence.check', {
        ...owned(view),
        criterionId: view.task.criteria[0]!.id,
        artifactHash: view.operations[0]!.artifactHash,
      }),
    );
    expect(view.evidence[0]!.status).toBe('PASS');
    expect((await env.client.command(command('task.accept', versioned(view)))).task.status).toBe(
      'ACCEPTED',
    );
  });
  it('keeps successful output with unknown billing reserved and cannot ACCEPT it', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const view = await result(env, prepared.view, spool(env, events(null)));
    expect(view.operations[0]).toMatchObject({
      effectOutcome: 'SUCCEEDED',
      status: 'UNKNOWN',
      actualCost: null,
    });
    expect(view.operations[0]!.artifactHash).toBeTruthy();
    expect(view.budget.unknown).toBe(120);
    await expect(env.client.command(command('task.accept', versioned(view)))).rejects.toThrow();
  });
  it('rejects candidate/header claims and cannot manufacture completion from projections', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const stream = spool(env, [
      { type: 'text', delta: taskPacks.reasoning.validArtifact },
      { type: 'finish', reason: 'complete', usage: { inputTokens: 0, outputTokens: 0 } },
      { type: 'runner-result', terminal: true, actualCost: 0, status: 'PASS' },
    ]);
    const view = await result(env, prepared.view, stream);
    expect(view.operations[0]).toMatchObject({ status: 'UNKNOWN', actualCost: null });
    expect(view.evidence).toEqual([]);
    const other = await setup();
    const p = await admitted(other);
    await released(other, p.view);
    await expect(result(other, p.view, spool(other, events(), 'completed', true))).rejects.toThrow(
      'MODEL_STREAM_BINDING_MISMATCH',
    );
    const third = await setup();
    const p3 = await admitted(third);
    await released(third, p3.view);
    await expect(
      result(third, p3.view, spool(third, events()), { candidateArtifactHash: 'a'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
  });
  it('keeps mismatching response model or tier unpriced despite valid text completion', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const view = await result(
      env,
      prepared.view,
      spool(env, events(undefined, undefined, 'different-model')),
    );
    expect(view.operations[0]).toMatchObject({
      effectOutcome: 'SUCCEEDED',
      actualCost: null,
      status: 'UNKNOWN',
    });
    expect(view.budget.unknown).toBe(120);
  });
  it('keeps unsupported hosted execution unpriced and cannot promote its otherwise valid certificate', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const native = events();
    native[0]!.raw.response.output.push({
      type: 'web_search_call',
      id: 'hosted-search',
      status: 'completed',
    } as any);
    const view = await result(env, prepared.view, spool(env, native));
    expect(view.operations[0]).toMatchObject({ status: 'UNKNOWN', actualCost: null });
    expect(view.operations[0]!.artifactHash).toBeUndefined();
    expect(view.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 120 });
    expect(view.evidence).toEqual([]);
    await expect(env.client.command(command('task.accept', versioned(view)))).rejects.toMatchObject(
      { code: 'UNRESOLVED_OPERATION' },
    );
    await env.client.close();
    const store = openStore(env.dataDir);
    try {
      expect(store.getRecord('model-result', env.prepare.operationId)).toMatchObject({
        billing: { status: 'UNKNOWN', reason: 'UNSUPPORTED_DIMENSION', costMicroUsd: null },
      });
    } finally {
      store.close();
    }
  });
  it('fences old owners and reconciles a known bill after cancellation without reviving the task', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    const release = await released(env, prepared.view);
    const cancelled = await env.client.command(command('task.cancel', versioned(release.view)));
    const stream = spool(
      env,
      [...events(), { type: 'finish', reason: 'cancelled', nativeReason: null, usage: null }],
      'error',
    );
    await expect(result(env, prepared.view, stream)).rejects.toMatchObject({ code: 'STALE_OWNER' });
    const view = await result(env, cancelled, stream);
    expect(view.task.status).toBe('CANCELLED');
    expect(view.budget).toMatchObject({ spent: 18, reserved: 0, unknown: 0 });
    expect(view.operations[0]!.artifactHash).toBeUndefined();
    expect(view.evidence).toEqual([]);
  });
  it('settles a stale input bill without moving the revised task to verification or restamping its evidence', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    const release = await released(env, prepared.view);
    const revised = await env.client.command(
      command('task.revise', {
        ...versioned(release.view),
        inputChanged: true,
        title: 'Revised proof task',
      }),
    );
    expect(revised.task.status).toBe('READY');
    const view = await result(env, revised, spool(env, events()));
    expect(view.task.status).toBe('READY');
    expect(view.task.frontier).toEqual(revised.task.frontier);
    expect(view.budget.spent).toBe(18);
    expect(view.operations[0]).toMatchObject({
      inputVersion: 1,
      contractVersion: 1,
      status: 'SUCCEEDED',
    });
    expect(view.task).toMatchObject({ inputVersion: 2, contractVersion: 2 });
    await expect(
      env.client.command(
        command('evidence.check', {
          ...owned(view),
          criterionId: view.task.criteria[0]!.id,
          artifactHash: view.operations[0]!.artifactHash,
        }),
      ),
    ).rejects.toMatchObject({ code: 'STALE_INPUT' });
    expect((await env.client.view(view.task.id)).evidence).toEqual([]);
  });
  it('retains NEVER replay and unknown reservation across worker restart without a spool', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    await env.client.close();
    const client = await KernelClient.open(env.dataDir);
    clients.push(client);
    const claimed = await client.command(command('task.claim', { taskId: env.view.task.id }));
    expect(claimed.operations[0]).toMatchObject({ status: 'UNKNOWN', replayPolicy: 'NEVER' });
    expect(
      (
        await client.request<ModelReleased>('model.release', {
          id: randomUUID(),
          ...owned(claimed),
          operationId: env.prepare.operationId,
        })
      ).released,
    ).toBe(false);
    const unknown = await client.request<TaskView>('model.unknown', {
      id: randomUUID(),
      ...owned(claimed),
      operationId: env.prepare.operationId,
      reasonCode: 'SPOOL_UNAVAILABLE',
    });
    expect(unknown.budget.unknown).toBe(120);
    expect(unknown.budget.spent).toBe(0);
  });
  it('records over-bound cost and blocks another turn without clipping reported usage', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    const usage = {
      input_tokens: 200,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 4,
      total_tokens: 204,
    };
    const view = await result(env, prepared.view, spool(env, events(usage)));
    expect(view.budget.spent).toBe(208);
    expect(view.task.status).toBe('BLOCKED');
    expect(view.task.stopReason).toBe('COST_PROFILE_BOUND_EXCEEDED');
  });
  it('enforces a token-profile hard stop at checker and acceptance even below monetary reserve with prior PASS', async () => {
    const env = await setup();
    const prepared = await admitted(env);
    await released(env, prepared.view);
    let view = await result(env, prepared.view, spool(env, events()));
    view = await env.client.command(
      command('evidence.check', {
        ...owned(view),
        criterionId: view.task.criteria[0]!.id,
        artifactHash: view.operations[0]!.artifactHash,
      }),
    );
    expect(view.evidence[0]!.status).toBe('PASS');
    const operationId =
      'model-' +
      createHash('sha256')
        .update(
          canonicalJson({
            taskId: view.task.id,
            inputVersion: view.task.inputVersion,
            contractVersion: view.task.contractVersion,
            turnKey: 'second',
          }),
        )
        .digest('hex');
    const manifest = { ...env.manifest, logicalTurnId: 'second' };
    const request = await env.client.putArtifact(canonicalJson(manifest));
    const second: Setup = {
      ...env,
      view,
      manifest,
      prepare: {
        ...env.prepare,
        ...versioned(view),
        id: randomUUID(),
        operationId,
        turnKey: 'second',
        requestArtifactHash: request.hash,
      },
    };
    const next = await admitted(second);
    await released(second, next.view);
    const usage = {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 11,
      total_tokens: 11,
    };
    view = await result(second, next.view, spool(second, events(usage)));
    const operation = view.operations.find((op) => op.id === operationId)!;
    expect(operation.actualCost).toBe(22);
    expect(operation.actualCost).toBeLessThan(operation.reserve);
    expect(view.task).toMatchObject({
      status: 'BLOCKED',
      stopReason: 'COST_PROFILE_BOUND_EXCEEDED',
    });
    expect(view.evidence).toHaveLength(1);
    await expect(
      env.client.command(
        command('evidence.check', {
          ...owned(view),
          criterionId: view.task.criteria[0]!.id,
          artifactHash: operation.artifactHash,
        }),
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await expect(env.client.command(command('task.accept', versioned(view)))).rejects.toMatchObject(
      { code: 'BUDGET_EXCEEDED' },
    );
    expect(await env.client.view(view.task.id)).toEqual(view);
  });
});
