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
import type { UserContextSource } from '../packages/kernel/src/user-context.js';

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

describe('offline cross-provider sequential collaboration through the real runner and SDKs', () => {
  it('runs OpenAI solve, Anthropic directed review, and OpenAI revision under one exact budget', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'horae-collaboration-runner-')),
      client = await KernelClient.open(directory);
    environments.push({ directory, client });
    const solver = 'offline-solver-openai',
      reviewer = 'offline-reviewer-anthropic';
    for (const [id, provider, model] of [
      ['solver', 'openai', solver],
      ['reviewer', 'anthropic', reviewer],
    ] as const)
      await client.request('connection.save', {
        expectedRevision: null,
        record: {
          id,
          label: id,
          provider,
          model,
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
      priceProfile: profile('openai', solver, 10),
    };
    let view = (
      await client.request<{ result: TaskView }>('control.userCreate', {
        ...identity(creation),
        taskId,
        input: creation,
      })
    ).result;
    view = await mutate(client, 'CollaborationConfigure', {
      taskId,
      expectedRevision: view.task.revision,
      reviewer: {
        connectionId: 'reviewer',
        connectionRevision: 1,
        maxOutputTokens: 1000,
        priceProfile: profile('anthropic', reviewer, 20),
      },
      rounds: 1,
      reason: 'Explicitly authorize the two distinct provider routes in this offline fixture.',
    });
    view = await mutate(client, 'Start', {
      taskId,
      expectedRevision: view.task.revision,
      maxSteps: 3,
    });
    const authorized = await client.request<UserTaskView>('control.userTask', { taskId });
    const packets: Array<{
      rootAuthority: { goal: string; hardConstraints: Array<{ id: string; text: string }> };
      collaboration: NonNullable<UserContextSource['collaboration']>;
    }> = [];
    const providers: string[] = [],
      credentials: string[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        input?: string;
        messages?: Array<{ content: string }>;
      };
      const provider = body.model === reviewer ? 'anthropic' : 'openai';
      const target = String(url);
      expect(
        target.startsWith(
          provider === 'openai' ? 'https://api.openai.com/' : 'https://api.anthropic.com/',
        ),
      ).toBe(true);
      expect(body.model).toBe(provider === 'openai' ? solver : reviewer);
      const prompt = body.input ?? body.messages?.[0]?.content;
      expect(typeof prompt).toBe('string');
      const packet = JSON.parse(
        prompt!.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
      ) as (typeof packets)[number];
      packets.push(packet);
      providers.push(provider);
      expect(packet.rootAuthority.goal).toBe(goal);
      expect(packet.rootAuthority.hardConstraints).toEqual([{ id: 'c', text: constraint }]);
      const c = packet.collaboration;
      const frontier = {
        summary: 'Continue the primary proof route while retaining assumption C.',
        nextSteps: [],
        unresolved: ['Independent verification remains required.'],
      };
      if (c.phase === 'SOLVE')
        return response('openai', solver, {
          version: 1,
          kind: 'candidate',
          message: 'Candidate retaining assumption C.',
          frontier,
        });
      if (c.phase === 'REVIEW') {
        expect(provider).toBe('anthropic');
        expect(c.candidate).not.toBeNull();
        expect(JSON.parse(c.candidate!.content).message).toBe('Candidate retaining assumption C.');
        return response('anthropic', reviewer, {
          version: 1,
          kind: 'review',
          message: 'Question the exact role of assumption C.',
          frontier: { summary: 'Reviewer-local notes', nextSteps: [], unresolved: [] },
          review: {
            candidateTurnId: c.candidate!.turnId,
            candidateArtifactHash: c.candidate!.artifactHash,
            findings: [
              {
                id: 'condition-c',
                kind: 'QUESTION',
                message: 'Explain why assumption C is necessary.',
              },
            ],
          },
        });
      }
      expect(c.phase).toBe('REVISE');
      expect(provider).toBe('openai');
      expect(c.review).not.toBeNull();
      expect(JSON.parse(c.review!.content).review.findings[0].id).toBe('condition-c');
      return response('openai', solver, {
        version: 1,
        kind: 'candidate',
        message: 'Revised candidate keeps C because it rules out the boundary counterexample.',
        frontier,
        reviewResponse: {
          reviewArtifactHash: c.review!.artifactHash,
          responses: [
            {
              id: 'condition-c',
              disposition: 'RETAIN',
              reason:
                'C rules out the stated boundary counterexample; keep the original assumption explicit.',
            },
          ],
        },
      });
    };
    await runUserTask(client, directory, taskId, authorized.run!.id, {
      fetch,
      credential: (config) => {
        credentials.push(config.provider);
        return `offline-fake-${config.provider}-key`;
      },
      expectedInputVersion: view.task.inputVersion,
      expectedContractVersion: view.task.contractVersion,
    });
    const final = await client.request<UserTaskView>('control.userTask', { taskId });
    expect(providers).toEqual(['openai', 'anthropic', 'openai']);
    expect(credentials).toEqual(providers);
    expect(packets.map((packet) => packet.collaboration.phase)).toEqual([
      'SOLVE',
      'REVIEW',
      'REVISE',
    ]);
    expect(final.collaboration!.state.phase).toBe('COMPLETE');
    expect(final.collaboration!.recentStages).toHaveLength(3);
    expect(final.view.task.id).toBe(taskId);
    expect(final.root.modelBinding.provider).toBe('openai');
    expect(final.view.budget).toEqual({
      limit: 40,
      spent: 40,
      reserved: 0,
      unknown: 0,
      available: 0,
    });
    const costs = new Map(
      final.view.operations.map((operation) => [operation.id, operation.actualCost]),
    );
    expect(
      final.turns
        .toSorted((a, b) => a.ordinal - b.ordinal)
        .map((turn) => costs.get(turn.operationId)),
    ).toEqual([10, 20, 10]);
    expect(final.view.operations.every((operation) => operation.status === 'SUCCEEDED')).toBe(true);
    expect(
      final.messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.modelSource?.provider),
    ).toEqual(providers);
    expect(final.reviews).toEqual([]);
    expect(final.view.evidence).toEqual([]);
    /*
     * Delivery ends the run instead of parking the final revision behind a
     * human-review gate. The version index stays available for evaluation and
     * workspace integration, but no chat acceptance action is exposed.
     */
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.state.candidate).toBeNull();
    expect(final.allowedActions.review).toBe(false);
    expect(final.candidatePortfolio.candidates).toHaveLength(2);
    expect(final.messages.filter((message) => message.role === 'assistant').at(-1)?.kind).toBe(
      'answer',
    );
    expect(
      ((await client.events(taskId)) as Array<{ type: string }>).some(
        (event) => event.type === 'HumanReviewRecorded',
      ),
    ).toBe(false);
  }, 30000);
});
