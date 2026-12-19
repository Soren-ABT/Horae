import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type { ConnectionSummary } from '../packages/contracts/src/connections.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const roots: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of roots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-control-collaboration-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function pricing(model: string) {
  const rate = { numerator: 1, denominator: 1 };
  return {
    id: 'offline-price-' + model,
    revision: 1,
    provider: 'openai',
    model,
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
    inputTokenCeiling: 1000,
    outputTokenCeiling: 100,
    provenance: {
      kind: 'user-configured',
      reference: 'Offline fixture values, not live provider rates',
    },
  };
}
function candidate(
  model: string,
  proposal: unknown = {
    version: 1,
    kind: 'candidate',
    message: 'A proposed result requiring independent criticism.',
    frontier: {
      summary: 'Candidate prepared.',
      nextSteps: ['Review the candidate.'],
      unresolved: [],
    },
  },
) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model,
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
async function setup(
  options: { native?: boolean; reviewerCredential?: boolean; fetch?: typeof globalThis.fetch } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-control-collaboration-'));
  roots.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  const protect = protector();
  const fetch = vi.fn<typeof globalThis.fetch>(
    options.fetch ??
      (async () => {
        throw new Error('UNEXPECTED_MODEL_REQUEST');
      }),
  );
  const service = new DesktopService(
    client,
    directory,
    () => {},
    options.native ? protect : undefined,
    options.native ?? false,
    { modelFetch: fetch, modelRequestTimeoutMs: 3000 },
  );
  services.push(service);
  const first = (await service.handle('desktop.saveConnection', {
    id: 'primary',
    label: 'Primary',
    provider: 'openai',
    model: 'model-a',
    ...(options.native ? { apiKey: 'OFFLINE-FAKE-A' } : {}),
  })) as ConnectionSummary;
  const second = (await service.handle('desktop.saveConnection', {
    id: 'reviewer',
    label: 'Reviewer',
    provider: 'openai',
    model: 'model-b',
    ...(options.native && options.reviewerCredential ? { apiKey: 'OFFLINE-FAKE-B' } : {}),
  })) as ConnectionSummary;
  const created = (await seedHistoricalTask(client, {
    connectionId: first.id,
    connectionRevision: first.revision,
    budgetMicroUsd: 10000,
    priceProfile: pricing(first.model),
    maxOutputTokens: 100,
    mode: 'general',
    goal: 'Keep the root problem and budget across solve, review, and revision.',
    hardConstraints: [
      { id: 'evidence', text: 'Criticism does not constitute an independent PASS.' },
    ],
  })) as TaskView;
  const input = {
    taskId: created.task.id,
    expectedRevision: created.task.revision,
    reviewer: {
      connectionId: second.id,
      connectionRevision: second.revision,
      priceProfile: pricing(second.model),
      maxOutputTokens: 100,
    },
    rounds: 1,
    reason: 'Explicitly authorize this reviewer for the same task.',
  };
  return { directory, client, service, created, first, second, input, fetch, protect };
}
async function state(s: Awaited<ReturnType<typeof setup>>): Promise<UserTaskView> {
  return (await s.service.handle('desktop.userTask', {
    taskId: s.created.task.id,
  })) as UserTaskView;
}
describe('retired review controls', () => {
  it('serves ordinary chat using only the selected model when the former reviewer has no credentials', async () => {
    const calls = vi.fn(async () => candidate('model-a'));
    const s = await setup({ native: true, fetch: calls });
    for (const method of [
      'desktop.configureUserCollaboration',
      'desktop.disableUserCollaboration',
      'desktop.reviewUserTask',
    ]) {
      await expect(s.service.handle(method, s.input)).rejects.toThrow();
    }
    expect(calls).toHaveBeenCalledTimes(0);
    await s.service.handle('desktop.startUserTask', {
      taskId: s.created.task.id,
      expectedRevision: s.created.task.revision,
      maxSteps: 4,
    });
    await s.service.drain();
    const current = await state(s);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(current.run?.reason).toBe('DELIVERED');
    expect(current.reviews).toHaveLength(0);
    expect(current.collaboration).toBeNull();
    expect(current.allowedActions.start).toBe(true);
    expect(
      (
        (await s.service.handle('desktop.userCollaborationStages', {
          taskId: s.created.task.id,
        })) as { total: number }
      ).total,
    ).toBe(0);
  });
});
