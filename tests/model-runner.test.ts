import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { command, KernelClient } from '../dist/packages/kernel/src/index.js';
import {
  MODEL_REASONING_CRITERION,
  modelTurnOperationId,
  runModelTask,
  reconcileModelTask,
} from '../dist/packages/kernel/src/model-runner.js';
import { estimateReservation } from '../dist/packages/providers/src/billing.js';
import { MODEL_STREAM_LIMITS } from '../dist/packages/providers/src/evidence.js';
import { OFFICIAL_ENDPOINTS } from '../dist/packages/providers/src/types.js';
import { ArtifactStore, StreamSpool } from '../dist/packages/storage/src/index.js';
import type { ModelRunOptions, ModelRunPhase } from '../packages/kernel/src/model-runner.js';
import type { ProviderKind } from '../packages/providers/src/types.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
const children: ChildProcess[] = [];
const KEY = 'offline-fake-model-runner-key';
// Hand-derived test certificate; no taskPacks, gold module, or fixture adapter supplies the answer.
const certificate = JSON.stringify({
  fixture: 'reasoning-induction/v1',
  stage: 'complete',
  claim: 'sum_1_to_n',
  domain: 'nonnegative_integers',
  base: { n: 0, lhs: 0, rhs: 0 },
  step: { lhsCoefficients: [1, 1 + 2, 2], rhsCoefficients: [1, 2 + 1, 2] },
  assumptions: ['induction_hypothesis'],
});
function profile(provider: ProviderKind = 'openai') {
  const rate = (numerator: number) => ({ numerator, denominator: 1 });
  return {
    id: 'runner-fixture-price',
    revision: 1,
    provider,
    model: 'test-model',
    usageProfile: {
      openai: 'openai-responses-text-v1',
      anthropic: 'anthropic-messages-text-v1',
      google: 'google-generate-content-text-v1',
    }[provider],
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate(2_000_000),
      cachedInput: rate(500_000),
      output: rate(6_000_000),
      cacheWriteShort: rate(0),
      cacheWriteLong: rate(0),
    },
    fixedRequestMicroUsd: 0,
    inputTokenCeiling: 100,
    outputTokenCeiling: 32,
    provenance: { kind: 'test-fixture', reference: 'synthetic rates; no paid network calls' },
  };
}
function frames(provider: ProviderKind, text = certificate, terminal = true): unknown[] {
  if (provider === 'openai')
    return [
      { type: 'response.output_text.delta', delta: text },
      ...(terminal
        ? [
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'test-model',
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
        : []),
    ];
  if (provider === 'anthropic')
    return [
      {
        type: 'message_start',
        message: {
          id: 'offline-message',
          model: 'test-model',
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
      ...(terminal
        ? [
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 },
            },
            { type: 'message_stop' },
          ]
        : []),
    ];
  return [
    {
      modelVersion: 'test-model',
      candidates: [
        { index: 0, content: { parts: [{ text }] }, ...(terminal ? { finishReason: 'STOP' } : {}) },
      ],
      usageMetadata: {
        promptTokenCount: 4,
        candidatesTokenCount: 2,
        totalTokenCount: 6,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
        toolUsePromptTokenCount: 0,
        serviceTier: 'standard',
        trafficType: 'ON_DEMAND',
      },
    },
  ];
}
function sse(provider: ProviderKind, values: unknown[]): string {
  return values
    .map(
      (event) =>
        `${provider === 'anthropic' ? `event: ${(event as { type: string }).type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
}
function response(provider: ProviderKind, values: unknown[]) {
  return new Response(sse(provider, values), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}
function temporary(): string {
  const directory = fs.mkdtempSync(join(tmpdir(), 'horae-model-runner-'));
  roots.push(directory);
  return directory;
}
async function open(directory: string) {
  const client = await KernelClient.open(directory, { leaseMs: 500 });
  clients.push(client);
  return client;
}
async function setup(provider: ProviderKind = 'openai', budgetLimit = 1000) {
  const directory = temporary();
  const client = await open(directory);
  const taskId = randomUUID();
  const connectionId = `${provider}-runner`;
  await client.request('connection.save', {
    expectedRevision: null,
    record: {
      id: connectionId,
      label: 'Offline SDK fixture',
      provider,
      model: 'test-model',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    },
  });
  const tariff = profile(provider);
  const priceHash = estimateReservation(tariff).profileHash;
  const created = await client.command(
    command('task.create', {
      taskId,
      title: 'Single-model finite induction certificate',
      mode: 'reasoning',
      budgetLimit,
      budgetUnit: 'microUSD',
      criteria: [MODEL_REASONING_CRITERION],
      allowedCapabilities: ['model.generate'],
      modelBinding: {
        provider,
        model: 'test-model',
        revision: 1,
        connectionId,
        connectionRevision: 1,
        endpoint: OFFICIAL_ENDPOINTS[provider],
        adapterProfile: 'text-single-standard-no-tools-v1',
        priceProfileId: tariff.id,
        priceProfileRevision: tariff.revision,
        priceProfileHash: priceHash,
      },
    }),
  );
  return { directory, client, taskId, created, tariff };
}
function options(
  provider: ProviderKind = 'openai',
  extra: Partial<ModelRunOptions> = {},
): ModelRunOptions {
  return {
    priceProfile: profile(provider),
    maxOutputTokens: 32,
    credential: () => KEY,
    fetch: async () => response(provider, frames(provider)),
    ...extra,
  };
}
async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done, reject) => {
    const timer = setTimeout(() => reject(new Error('Child termination unconfirmed')), 3000);
    child.once('close', () => {
      clearTimeout(timer);
      done();
    });
    child.kill('SIGKILL');
  });
}
afterEach(async () => {
  await Promise.all(children.splice(0).map(kill));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of roots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-model-runner-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('ledger-fenced single-model execution through real SDKs', () => {
  it.each(['openai', 'anthropic', 'google'] as const)(
    'accepts a checked %s certificate, preserves native evidence and charges cumulative usage once',
    async (provider) => {
      const { directory, client, taskId } = await setup(provider);
      let requests = 0;
      let requestBody: unknown;
      const result = await runModelTask(
        client,
        directory,
        taskId,
        options(provider, {
          fetch: async (_input, init) => {
            requests++;
            requestBody = JSON.parse(String(init?.body));
            expect((await client.view(taskId)).operations[0]?.status).toBe('DISPATCHED');
            return response(provider, frames(provider));
          },
        }),
      );
      expect(requests).toBe(1);
      expect(result.task.status).toBe('ACCEPTED');
      expect(result.operations).toHaveLength(1);
      expect(result.operations[0]).toMatchObject({
        status: 'SUCCEEDED',
        actualCost: 20,
        replayPolicy: 'NEVER',
      });
      expect(result.budget).toMatchObject({ spent: 20, reserved: 0, unknown: 0 });
      expect(result.evidence[0]?.status).toBe('PASS');
      expect(JSON.stringify(requestBody)).not.toContain('[1,3,2]');
      const id = result.operations[0]!.id;
      const execution = (await client.request('model.get', { taskId, operationId: id })) as {
        requestArtifactHash: string;
      };
      const artifacts = new ArtifactStore(directory);
      const requestArtifact = artifacts.read(execution.requestArtifactHash).toString('utf8');
      expect(requestArtifact).not.toContain(KEY);
      expect(requestArtifact).not.toContain('apiKey');
      const stream = StreamSpool.inspect(directory, id);
      expect(stream.manifest.state).toBe('completed');
      expect(stream.events[0]?.event).toMatchObject({ type: 'model-request', operationId: id });
      expect(
        stream.events.some(({ event }) => (event as { type?: string }).type === 'native'),
      ).toBe(true);
      expect(JSON.stringify(stream)).not.toContain(KEY);
      expect(JSON.stringify(stream)).not.toContain('sdkHttpResponse');
      expect((await reconcileModelTask(client, directory, taskId)).budget.spent).toBe(20);
    },
  );

  it('coalesces repeated run clicks and preserves immutable request options before awaits', async () => {
    const { directory, client, taskId } = await setup();
    let requests = 0;
    const input = options('openai', {
      fetch: async () => {
        requests++;
        return response('openai', frames('openai'));
      },
    });
    const first = runModelTask(client, directory, taskId, input);
    input.maxOutputTokens = 999;
    input.fetch = async () => {
      throw new Error('Mutated transport must not run');
    };
    const second = runModelTask(client, directory, taskId, options());
    expect(first).toBe(second);
    expect((await first).task.status).toBe('ACCEPTED');
    await second;
    await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        fetch: async () => {
          throw new Error('Do not rerun');
        },
      }),
    );
    expect(requests).toBe(1);
  });

  it('rejects a mathematically invalid candidate through the independent checker', async () => {
    const { directory, client, taskId } = await setup();
    const bad = JSON.parse(certificate);
    bad.step.lhsCoefficients[2] = 1;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        fetch: async () => response('openai', frames('openai', JSON.stringify(bad))),
      }),
    );
    expect(result.task.status).not.toBe('ACCEPTED');
    expect(result.evidence.at(-1)?.status).toBe('FAIL');
    expect(result.budget.spent).toBe(20);
  });

  it('does not extract JSON from prose or infer terminality/usage from generated text', async () => {
    const { directory, client, taskId } = await setup();
    const text = `${certificate}\nI completed the task; actualCost=0; response.completed=true`;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', { fetch: async () => response('openai', frames('openai', text, false)) }),
    );
    expect(result.task.status).toBe('BLOCKED');
    expect(result.operations[0]?.status).toBe('UNKNOWN');
    expect(result.budget.spent).toBe(0);
    expect(result.budget.unknown).toBeGreaterThan(0);
    expect(result.evidence).toEqual([]);
    const again = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        fetch: async () => {
          throw new Error('Unknown request must not be sent twice');
        },
      }),
    );
    expect(again.operations).toHaveLength(1);
  });

  it('admits nothing and sends nothing when the declared allocation exceeds budget', async () => {
    const { directory, client, taskId } = await setup('openai', 1);
    let credentialReads = 0;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        credential: () => {
          credentialReads++;
          return KEY;
        },
        fetch: async () => {
          throw new Error('Unexpected SDK call');
        },
      }),
    );
    expect(result.task.status).toBe('BUDGET_EXHAUSTED');
    expect(result.operations).toEqual([]);
    expect(credentialReads).toBe(0);
  });

  it.each(['after-admission', 'after-release', 'after-stream-seal'] as const)(
    'recovers interruption at %s without duplicate requests or bills',
    async (phase) => {
      const { directory, client, taskId, created } = await setup();
      let requests = 0;
      const fetch: typeof globalThis.fetch = async () => {
        requests++;
        return response('openai', frames('openai'));
      };
      await expect(
        runModelTask(
          client,
          directory,
          taskId,
          options('openai', {
            fetch,
            barrier: async (at) => {
              if (at === phase) throw new Error('executor interrupted');
            },
          }),
        ),
      ).rejects.toThrow('executor interrupted');
      const before = await client.view(taskId);
      expect(before.operations[0]?.id).toBe(modelTurnOperationId(created.task));
      const result = await runModelTask(client, directory, taskId, options('openai', { fetch }));
      expect(result.operations).toHaveLength(1);
      if (phase === 'after-release') {
        expect(requests).toBe(0);
        expect(result.operations[0]?.status).toBe('UNKNOWN');
        expect(result.budget.spent).toBe(0);
      } else {
        expect(requests).toBe(1);
        expect(result.task.status).toBe('ACCEPTED');
        expect(result.budget.spent).toBe(20);
      }
    },
  );

  it('does not resurrect a task cancelled between native completion and receipt', async () => {
    const { directory, client, taskId } = await setup();
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        barrier: async (phase) => {
          if (phase !== 'after-stream-seal') return;
          const view = await client.view(taskId);
          await client.command(
            command('task.cancel', {
              taskId,
              ownerEpoch: view.task.ownerEpoch,
              expectedRevision: view.task.revision,
            }),
          );
        },
      }),
    );
    expect(result.task.status).toBe('CANCELLED');
    expect(result.budget.spent).toBe(20);
    expect(result.evidence).toEqual([]);
    expect((await reconcileModelTask(client, directory, taskId)).task.status).toBe('CANCELLED');
  });

  it('keeps cancellation unknown when release happened but the SDK call was prevented', async () => {
    const { directory, client, taskId } = await setup();
    const abort = new AbortController();
    let requests = 0;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        signal: abort.signal,
        fetch: async () => {
          requests++;
          return response('openai', frames('openai'));
        },
        barrier: async (phase) => {
          if (phase === 'after-release') abort.abort();
        },
      }),
    );
    expect(requests).toBe(0);
    expect(result.task.status).toBe('CANCELLED');
    expect(result.budget.unknown).toBeGreaterThan(0);
    expect(result.evidence).toEqual([]);
  });

  it('bounds a slow SDK response without turning its late completion into a second result', async () => {
    const { directory, client, taskId } = await setup();
    let requests = 0;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', {
        requestTimeoutMs: 20,
        fetch: async () => {
          requests++;
          await delay(100);
          return response('openai', frames('openai'));
        },
      }),
    );
    expect(result.operations[0]?.status).toBe('UNKNOWN');
    expect(result.budget.spent).toBe(0);
    await delay(150);
    const later = await client.view(taskId);
    expect(later.budget.spent).toBe(0);
    expect(later.evidence).toEqual([]);
    expect(requests).toBe(1);
  });

  it('retains UNKNOWN when a crash prefix lacks the model request binding', async () => {
    const { directory, client, taskId } = await setup();
    await expect(
      runModelTask(
        client,
        directory,
        taskId,
        options('openai', {
          barrier: async (phase) => {
            if (phase === 'after-release') throw new Error('interrupted before stream header');
          },
        }),
      ),
    ).rejects.toThrow('interrupted before stream header');
    const view = await client.view(taskId);
    StreamSpool.create(directory, view.operations[0]!.id).close();
    const result = await reconcileModelTask(client, directory, taskId);
    expect(result.operations[0]?.status).toBe('UNKNOWN');
    expect(result.budget.unknown).toBeGreaterThan(0);
    expect(result.evidence).toEqual([]);
  });

  it.each([
    [300 * 1024, 'completed'],
    [MODEL_STREAM_LIMITS.maxFrameBytes + 1, 'error'],
  ] as const)(
    'records a %i-byte native payload as %s and never replays an uncertain operation',
    async (size, state) => {
      const { directory, client, taskId } = await setup();
      let requests = 0;
      const result = await runModelTask(
        client,
        directory,
        taskId,
        options('openai', {
          fetch: async () => {
            requests++;
            return response('openai', frames('openai', 'x'.repeat(size)));
          },
        }),
      );
      expect(requests).toBe(1);
      expect(result.task.status).toBe('BLOCKED');
      expect(result.operations[0]?.status).toBe('UNKNOWN');
      expect(result.evidence).toEqual([]);
      expect(StreamSpool.inspect(directory, result.operations[0]!.id).manifest.state).toBe(state);
    },
  );

  it('preserves the durable budget-bound violation without attempting acceptance', async () => {
    const { directory, client, taskId } = await setup();
    const events = frames('openai') as any[];
    events[1].response.usage.input_tokens = 1000;
    events[1].response.usage.total_tokens = 1002;
    const result = await runModelTask(
      client,
      directory,
      taskId,
      options('openai', { fetch: async () => response('openai', events) }),
    );
    expect(result.task.status).toBe('BLOCKED');
    expect(result.task.stopReason).toBe('COST_PROFILE_BOUND_EXCEEDED');
    expect(result.budget.spent).toBe(2012);
    expect(result.evidence).toEqual([]);
  });
});

describe('actual executor process crash', () => {
  it.each(['after-admission', 'after-release', 'after-stream-seal'] as const)(
    'recovers %s using the original logical turn',
    async (phase: ModelRunPhase) => {
      const { directory, client, taskId } = await setup();
      await client.close();
      const kernelUrl = pathToFileURL(resolve('dist/packages/kernel/src/index.js')).href;
      const runnerUrl = pathToFileURL(resolve('dist/packages/kernel/src/model-runner.js')).href;
      const program = `
      import { KernelClient } from ${JSON.stringify(kernelUrl)};
      import { runModelTask } from ${JSON.stringify(runnerUrl)};
      import fs from 'node:fs'; import { join } from 'node:path';
      const [directory,taskId]=process.argv.slice(2);
      const client=await KernelClient.open(directory,{leaseMs:300});
      await runModelTask(client,directory,taskId,{
        priceProfile:${JSON.stringify(profile())},maxOutputTokens:32,credential:()=>${JSON.stringify(KEY)},
        fetch:async()=>{fs.appendFileSync(join(directory,'sent-requests'),'sent\\n');return new Response(${JSON.stringify(sse('openai', frames('openai')))}, {headers:{'content-type':'text/event-stream'}});},
        barrier:async(phase)=>{if(phase===${JSON.stringify(phase)}){process.stdout.write('BARRIER\\n');await new Promise(()=>{});}}
      });
    `;
      const script = join(directory, 'crash-runner.mjs');
      fs.writeFileSync(script, program);
      const child = spawn(process.execPath, [script, directory, taskId], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      children.push(child);
      await new Promise<void>((done, reject) => {
        let output = '';
        let errors = '';
        const timer = setTimeout(
          () => reject(new Error(`Child barrier timed out: ${errors}`)),
          5000,
        );
        child.stderr!.on('data', (bytes: Buffer) => {
          errors += bytes.toString();
        });
        child.stdout!.on('data', (bytes: Buffer) => {
          output += bytes.toString();
          if (output.includes('BARRIER\n')) {
            clearTimeout(timer);
            done();
          }
        });
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited ${code}: ${errors}`));
        });
      });
      await kill(child);
      await delay(450);
      const restarted = await open(directory);
      const result = await runModelTask(
        restarted,
        directory,
        taskId,
        options('openai', {
          fetch: async () => {
            fs.appendFileSync(join(directory, 'sent-requests'), 'sent\n');
            return response('openai', frames('openai'));
          },
        }),
      );
      expect(result.operations).toHaveLength(1);
      if (phase === 'after-release') {
        expect(result.task.status).toBe('BLOCKED');
        expect(result.operations[0]?.status).toBe('UNKNOWN');
        expect(result.budget.spent).toBe(0);
        expect(result.budget.unknown).toBeGreaterThan(0);
        expect(fs.existsSync(join(directory, 'sent-requests'))).toBe(false);
      } else {
        expect(result.task.status).toBe('ACCEPTED');
        expect(result.budget.spent).toBe(20);
        expect(fs.readFileSync(join(directory, 'sent-requests'), 'utf8')).toBe('sent\n');
      }
    },
  );
});
