import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { reasoningCertificatePrompt } from '../packages/kernel/src/model-contract.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ModelTaskPlan } from '../packages/contracts/src/model-task-plan.js';
import type { TaskView } from '../packages/kernel/src/engine.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-model-plan-')
    )
      throw new Error('UNSAFE_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function hash(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-model-plan-'));
  roots.push(dataDir);
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const connection = {
    id: 'connection',
    label: 'No credential yet',
    provider: 'openai',
    model: 'test-model',
    revision: 1,
    credentialRef: null,
    verification: 'UNTESTED',
    deleted: false,
  };
  await client.request('connection.save', { record: connection, expectedRevision: null });
  const rate = { numerator: 1_000_000, denominator: 1 };
  const payload = {
    id: randomUUID(),
    hash: '',
    taskId: randomUUID(),
    connectionId: connection.id,
    connectionRevision: 1,
    title: 'Finite proof',
    budgetMicroUsd: 1000,
    maxOutputTokens: 10,
    prompt: reasoningCertificatePrompt(),
    priceProfile: {
      id: 'declared-price',
      revision: 1,
      provider: 'openai',
      model: 'test-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 100,
      outputTokenCeiling: 10,
      provenance: { kind: 'user-configured', reference: 'Synthetic explicit user declaration' },
    },
  };
  payload.hash = hash(payload);
  return { client, dataDir, connection, payload };
}
type Applied = { result: TaskView; applied: boolean };
describe('durable desktop model plan', () => {
  it('atomically creates a frozen secret-free plan without requiring a credential or dispatching', async () => {
    const { client, payload } = await setup();
    const created = await client.request<Applied>('control.modelCreate', payload);
    expect(created.applied).toBe(true);
    expect(created.result.task).toMatchObject({ status: 'READY', budgetUnit: 'microUSD' });
    expect(created.result.operations).toEqual([]);
    const plan = await client.request<ModelTaskPlan>('control.modelTaskPlan', payload.taskId);
    expect(plan).toMatchObject({
      taskId: payload.taskId,
      prompt: payload.prompt,
      execution: null,
      modelBinding: { connectionId: 'connection', connectionRevision: 1 },
      reservation: {
        reserveMicroUsd: 110,
        guarantee: 'internal-allocation',
        externalValidationRequired: true,
      },
    });
    expect(JSON.stringify(plan)).not.toMatch(/credentialRef|apiKey/);
    const operationId =
      'model-' +
      hash({ taskId: payload.taskId, inputVersion: 1, contractVersion: 1, turnKey: 'initial' });
    const manifest = {
      version: 1,
      kind: 'reasoning-certificate-request',
      taskId: payload.taskId,
      inputVersion: 1,
      contractVersion: 1,
      logicalTurnId: 'initial',
      connectionId: 'connection',
      connectionRevision: 1,
      priceProfileHash: plan.reservation.profileHash,
      request: { prompt: payload.prompt, maxOutputTokens: 10 },
    };
    const artifact = await client.putArtifact(canonicalJson(manifest));
    const prepare = {
      id: randomUUID(),
      taskId: payload.taskId,
      ownerEpoch: created.result.task.ownerEpoch,
      expectedRevision: created.result.task.revision,
      operationId,
      turnKey: 'initial',
      connectionId: 'connection',
      connectionRevision: 1,
      requestArtifactHash: artifact.hash,
      priceProfile: plan.priceProfile,
      expectedPriceProfileHash: plan.reservation.profileHash,
      maxOutputTokens: 10,
    };
    await expect(client.request('model.prepare', prepare)).rejects.toMatchObject({
      code: 'CREDENTIAL_UNAVAILABLE',
    });
    const changed = await client.putArtifact(
      canonicalJson({
        ...manifest,
        request: { ...manifest.request, prompt: 'Changed after authorization' },
      }),
    );
    await expect(
      client.request('model.prepare', {
        ...prepare,
        id: randomUUID(),
        requestArtifactHash: changed.hash,
      }),
    ).rejects.toMatchObject({ code: 'MODEL_PLAN_MISMATCH' });
    expect((await client.view(payload.taskId)).operations).toEqual([]);
  });
  it('replays create and run receipts across restart without duplicating tasks or granting another run', async () => {
    const env = await setup();
    const created = await env.client.request<Applied>('control.modelCreate', env.payload);
    const run = {
      id: randomUUID(),
      hash: hash({ taskId: env.payload.taskId, action: 'run' }),
      taskId: env.payload.taskId,
    };
    const authorized = await env.client.request<Applied>('control.modelRun', run);
    expect(authorized).toEqual({ result: created.result, applied: true });
    await env.client.close();
    const client = await KernelClient.open(env.dataDir);
    clients.push(client);
    expect(
      await client.request('control.modelCreate', { ...env.payload, taskId: randomUUID() }),
    ).toEqual({ result: created.result, applied: false });
    expect(await client.request('control.modelRun', run)).toEqual({
      result: authorized.result,
      applied: false,
    });
    expect(await client.list()).toHaveLength(1);
    expect((await client.view(env.payload.taskId)).operations).toEqual([]);
    await expect(
      client.request('control.modelCreate', { ...env.payload, hash: 'a'.repeat(64) }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    await expect(
      client.request('control.modelRun', { ...run, hash: 'b'.repeat(64) }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
  });
  it('leaves no task, plan or receipt after invalid connection, pricing or prompt validation', async () => {
    const { client, payload } = await setup();
    for (const changed of [
      { connectionRevision: 2 },
      { priceProfile: { ...payload.priceProfile, model: 'different-model' } },
      { prompt: 'Unapproved different problem' },
    ]) {
      await expect(
        client.request('control.modelCreate', { ...payload, ...changed }),
      ).rejects.toThrow();
      expect(await client.list()).toEqual([]);
      expect(await client.request('control.modelTaskPlan', payload.taskId)).toBeNull();
      expect(
        await client.request('control.receipt', { id: payload.id, hash: payload.hash }),
      ).toEqual({ found: false });
    }
    expect((await client.request<Applied>('control.modelCreate', payload)).applied).toBe(true);
  });
});
