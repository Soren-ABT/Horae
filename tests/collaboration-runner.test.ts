import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { runUserTask } from '../dist/packages/kernel/src/user-runner.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { TaskView } from '../packages/kernel/src/engine.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const environments: Array<{ directory: string; client: KernelClient }> = [];
afterEach(async () => {
  for (const { directory, client } of environments.splice(0)) {
    await client.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-collaboration-runner-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const identity = (input: unknown) => ({
  id: randomUUID(),
  hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
});
async function mutate(client: KernelClient, method: string, input: unknown) {
  return (
    await client.request<{ result: TaskView }>(`control.user${method}`, {
      ...identity({ method, input }),
      input,
    })
  ).result;
}
function profile(provider: 'openai' | 'anthropic', model: string, fee: number) {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: `offline-${provider}-price`,
    revision: 1,
    provider,
    model,
    usageProfile: provider === 'openai' ? 'openai-responses-text-v1' : 'anthropic-messages-text-v1',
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
    fixedRequestMicroUsd: fee,
    inputTokenCeiling: 10000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Explicit offline synthetic fixed-fee protocol fixture; not a provider tariff',
    },
  };
}
function response(provider: 'openai' | 'anthropic', model: string, proposal: unknown) {
  const text = canonicalJson(proposal);
  const frames =
    provider === 'openai'
      ? [
          { type: 'response.output_text.delta', delta: text },
          {
            type: 'response.completed',
            response: {
              id: randomUUID(),
              status: 'completed',
              model,
              service_tier: 'default',
              output: [],
              usage: {
                input_tokens: 4,
                output_tokens: 2,
                total_tokens: 6,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                output_tokens_details: { reasoning_tokens: 0 },
              },
            },
          },
        ]
      : [
          {
            type: 'message_start',
            message: {
              id: randomUUID(),
              model,
              role: 'assistant',
              type: 'message',
              content: [],
              usage: {
                input_tokens: 4,
                output_tokens: 1,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                service_tier: 'standard',
                speed: 'standard',
                inference_geo: null,
              },
            },
          },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        ];
  return new Response(
    frames
      .map(
        (frame) =>
          `${provider === 'anthropic' ? `event: ${frame.type}\n` : ''}data: ${JSON.stringify(frame)}\n\n`,
      )
      .join(''),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

describe('ordinary chat through the provider SDK', () => {
  it.each(['openai', 'anthropic'] as const)(
    'delivers %s text with one authorized call and no reviewer request',
    async (provider) => {
      const directory = mkdtempSync(join(tmpdir(), 'horae-collaboration-runner-')),
        client = await KernelClient.open(directory);
      environments.push({ directory, client });
      const solver = 'offline-' + provider;
      await client.request('connection.save', {
        expectedRevision: null,
        record: {
          id: 'solver',
          label: 'primary',
          provider,
          model: solver,
          revision: 1,
          credentialRef: randomUUID(),
          verification: 'UNTESTED',
          deleted: false,
        },
      });
      const taskId = randomUUID(),
        goal = 'Resolve the supplied mathematical claim without changing its assumptions.',
        constraint = 'Keep assumption C explicit; a model review is not a proof.';
      const creation = {
        mode: 'general',
        goal,
        hardConstraints: [{ id: 'c', text: constraint }],
        connectionId: 'solver',
        connectionRevision: 1,
        budgetMicroUsd: 40,
        maxOutputTokens: 1000,
        priceProfile: profile(provider, solver, 10),
      };
      let view = (
        await client.request<{ result: TaskView }>('control.userCreate', {
          ...identity(creation),
          taskId,
          input: creation,
        })
      ).result;
      view = await mutate(client, 'Start', {
        taskId,
        expectedRevision: view.task.revision,
        maxSteps: 3,
      });
      const authorized = await client.request<UserTaskView>('control.userTask', { taskId });
      const message = '经两位助手独立核对，结果一致。';
      let requests = 0;
      const fetch: typeof globalThis.fetch = async () => {
        requests++;
        return response(provider, solver, {
          version: 1,
          kind: 'candidate',
          message,
          frontier: { summary: message, nextSteps: [], unresolved: [] },
        });
      };
      await runUserTask(client, directory, taskId, authorized.run!.id, {
        fetch,
        credential: () => 'offline-synthetic-key',
        expectedInputVersion: view.task.inputVersion,
        expectedContractVersion: view.task.contractVersion,
      });
      const final = await client.request<UserTaskView>('control.userTask', { taskId });
      expect(requests).toBe(1);
      expect(final.run?.reason).toBe('DELIVERED');
      expect(final.messages.map((m) => m.excerpt)).toEqual([message]);
      expect(final.view.budget.spent).toBe(10);
      expect(final.collaboration).toBeNull();
      expect(final.reviews).toHaveLength(0);
    },
  );
});
