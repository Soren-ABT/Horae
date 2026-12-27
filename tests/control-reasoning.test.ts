import {
  replayRouting,
  replayIntent,
  replaySpeech,
  replayUse,
  type ReplayHandoff,
} from './helpers/discussion-replay.js';
import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import {
  NATIVE_REPORT_DELIVERY_FUNCTION,
  nativeReportDeliveryResult,
} from '../packages/kernel/src/native-report-delivery.js';
import { openStore } from '../packages/storage/src/index.js';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { z } from 'zod';
import type { CollaborationModelInputSchema } from '../packages/contracts/src/collaboration.js';
import type {
  StartUserReasoningInput,
  UserReasoningView,
  UserReasoningList,
  UserReasoningPolicyView,
  UserReasoningTriggersPage,
} from '../packages/contracts/src/reasoning-assist.js';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';

const directories: string[] = [];
const clients: KernelClient[] = [];
const services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-reasoning-control-')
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
function proposal(kind: string, message: string, extra = {}) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function response(value: unknown, model = 'offline-reasoner', output: unknown[] = []) {
  return new Response(
    [
      {
        type: 'response.output_text.delta',
        delta: typeof value === 'string' ? value : JSON.stringify(value),
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model,
          service_tier: 'default',
          output,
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
const report = {
  result: 'RESOLVED_IN_SCOPE',
  claims: [{ id: 'bound', text: 'The bound holds only under assumption A.' }],
  assumptions: ['A is an assumption supplied for this offline fixture.'],
  unresolved: [],
};
async function setup(
  options: {
    native?: boolean;
    nativeRoot?: boolean;
    goal?: string;
    mode?: 'general' | 'research';
    rootProvider?: 'openai' | 'anthropic';
    fetch?: typeof globalThis.fetch;
    requestTimeoutMs?: number;
    webSearchFetch?: typeof globalThis.fetch;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-control-'));
  directories.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  let calls = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(
    options.fetch ??
      (async () => {
        calls++;
        if (calls === 1) return response(proposal('candidate', 'Original root candidate.'));
        if (calls === 2)
          return response(proposal('progress', 'Check the missing intermediate bound.'));
        return response(
          proposal('candidate', 'Conditional intermediate conclusion.', {
            reasoningReport: report,
          }),
        );
      }),
  );
  const native = options.native ?? true;
  const service = new DesktopService(
    client,
    directory,
    () => {},
    native ? protector() : undefined,
    native,
    {
      modelFetch: fetch,
      modelRequestTimeoutMs: options.requestTimeoutMs ?? 2000,
      ...(options.webSearchFetch ? { network: { webSearchFetch: options.webSearchFetch } } : {}),
    },
  );
  services.push(service);
  const provider = options.rootProvider ?? 'openai';
  await service.handle('desktop.saveConnection', {
    id: 'reasoner',
    label: 'Offline only',
    provider,
    model: 'offline-reasoner',
    ...(native ? { apiKey: 'OFFLINE-FAKE-KEY' } : {}),
  });
  const zero = { numerator: 0, denominator: 1 };
  const created = (await seedHistoricalTask(client, {
    connectionId: 'reasoner',
    connectionRevision: 1,
    mode: options.mode ?? 'research',
    goal: options.goal ?? 'Study the system while preserving assumption A.',
    hardConstraints: [
      { id: 'scope', text: 'A conditional derivation is not a completed research task.' },
    ],
    budgetMicroUsd: 10000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-fixed',
      revision: 1,
      provider,
      model: 'offline-reasoner',
      usageProfile:
        provider === 'anthropic' ? 'anthropic-messages-text-v1' : 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: options.nativeRoot
        ? 'native-client-tools-v1'
        : 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline SDK fixture; no provider pricing assertion.',
      },
    },
  })) as TaskView;
  const state = async () =>
    (await service.handle('desktop.userTask', { taskId: created.task.id })) as UserTaskView;
  return { service, client, created, fetch, state, directory };
}

type LocalProvider = 'openai' | 'anthropic' | 'google';
async function addReasoningModel(
  s: Awaited<ReturnType<typeof setup>>,
  id: string,
  provider: LocalProvider,
  cost: number,
  credential = true,
): Promise<z.infer<typeof CollaborationModelInputSchema>> {
  await s.service.handle('desktop.saveConnection', {
    id,
    label: 'Offline local ' + id,
    provider,
    model: id,
    ...(credential ? { apiKey: 'OFFLINE-FAKE-' + id } : {}),
  });
  const zero = { numerator: 0, denominator: 1 };
  return {
    connectionId: id,
    connectionRevision: 1,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-local-' + id,
      revision: 1,
      provider,
      model: id,
      usageProfile: (
        {
          openai: 'openai-responses-text-v1',
          anthropic: 'anthropic-messages-text-v1',
          google: 'google-generate-content-text-v1',
        } as const
      )[provider],
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: cost,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline local role fixture, not real API prices.',
      },
    },
  };
}

function providerResponse(
  provider: LocalProvider,
  model: string,
  value: unknown,
  toolUse?: { id: string; name: string; truncatedInput?: string },
) {
  if (provider === 'openai') return response(value, model);
  const text = JSON.stringify(value);
  const frames: unknown[] =
    provider === 'anthropic'
      ? [
          {
            type: 'message_start',
            message: {
              id: 'offline-local-' + randomUUID(),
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: toolUse
              ? { type: 'tool_use', id: toolUse.id, name: toolUse.name, input: {} }
              : { type: 'text', text: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: toolUse
              ? { type: 'input_json_delta', partial_json: toolUse.truncatedInput ?? text }
              : { type: 'text_delta', text },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: {
              stop_reason:
                toolUse?.truncatedInput !== undefined
                  ? 'max_tokens'
                  : toolUse
                    ? 'tool_use'
                    : 'end_turn',
            },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        ]
      : [
          {
            modelVersion: model,
            candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason: 'STOP' }],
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
  return new Response(
    frames
      .map(
        (event) =>
          `${provider === 'anthropic' ? `event: ${(event as { type: string }).type}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

async function pipelineInput(
  s: Awaited<ReturnType<typeof setup>>,
  options: {
    rounds?: number;
    missingCriticCredential?: boolean;
  } = {},
): Promise<StartUserReasoningInput> {
  const solver = await addReasoningModel(s, 'local-solver', 'openai', 10);
  const critic = await addReasoningModel(
    s,
    'local-critic',
    'anthropic',
    20,
    !options.missingCriticCredential,
  );
  const synthesis = await addReasoningModel(s, 'local-synthesis', 'google', 30);
  return {
    ...(await startInput(s)),
    maxCalls: 1 + 2 * (options.rounds ?? 1),
    runPolicy: { maxSteps: 8 },
    execution: {
      kind: 'SEQUENTIAL_REVIEW',
      solver,
      critic,
      synthesis,
      rounds: options.rounds ?? 1,
      reason: 'Explicitly authorize three offline recipients for this local derivation only.',
    },
  };
}

describe('local multi-model reasoning across real SDK adapters', () => {
  it('delivers native prose after a discussion on the first call without requiring a receipt', async () => {
    const plain = '未经回执确认的第一份正文。';
    const final = '按双方已核查的假设给出结论。';
    const reports: ReplayHandoff[] = [];
    const references: string[] = [];
    const s = await setup({
      nativeRoot: true,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const wire = body.input.at(-1).content as string;
        const packet = JSON.parse(
          wire.startsWith('{') ? wire : wire.slice(wire.lastIndexOf('\n\n') + 2),
        );
        if (packet.userMessage) return response(replayRouting('DIAGNOSE'));
        if (packet.seat) return response(replaySpeech(packet, '两组观测独立时才适用。'));
        const report = packet.dialogueReports[0] as ReplayHandoff;
        const ads = (body.instructions as string)
          .split('\n')
          .filter((line) => /^HORAE_REPORT_RECEIPT_V1 /.test(line));
        expect(ads).toHaveLength(1);
        const ref = /^HORAE_REPORT_RECEIPT_V1 (R-[0-9a-f]{12})$/.exec(ads[0]!)![1]!;
        reports.push(report);
        references.push(ref);
        if (reports.length > 2) throw new Error('Unexpected further report attempt');
        const { workUnitId: _unit, reportArtifactHash: _hash, ...decision } = replayUse(report);
        const text =
          reports.length === 1
            ? plain
            : JSON.stringify(
                proposal('candidate', final, { dialogueUse: { reportRef: ref, ...decision } }),
              );
        return response(text, body.model, [
          {
            type: 'message',
            id: 'reply-' + reports.length,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        ]);
      },
    });
    await s.service.handle('desktop.startUserReasoning', {
      ...(await startInput(s)),
      maxCalls: 9,
      runPolicy: { maxSteps: 14 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1 },
    });
    await s.service.drain();
    expect(reports).toHaveLength(1);
    expect(references).toHaveLength(1);
    const local = await get(s);
    const state = await s.state();
    const attempts = state.turns.filter(
      (turn) => turn.dialogueReportWorkUnitId === local.unit.workUnitId,
    );
    expect(attempts).toHaveLength(1);
    expect(state.run?.reason).toBe('DELIVERED');
    expect(local.unit.dialogue!.deliveredTurnId).toBe(attempts[0]!.id);
    expect(local.unit.dialogue!.directed!.use).toBeUndefined();
    const replies = state.messages.filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.excerpt)).toEqual([plain]);
    expect(local.deliveredAnswer).toMatchObject({
      messageId: replies[0]!.id,
      artifactHash: replies[0]!.artifactHash,
    });
  }, 60_000);

  it('limits bilateral public search to the issued seat and cites its settled artifact', async () => {
    const query = 'public mathematical scheduling constraints';
    const link = 'https://example.org/public-fixture';
    const key = 'OFFLINE-FAKE-SEARCH-KEY';
    const searchFetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      const request = new URL(String(url));
      expect(request.origin).toBe('https://api.search.brave.com');
      expect(request.searchParams.get('q')).toBe(query);
      expect(new Headers(init?.headers).get('x-subscription-token')).toBe(key);
      return Response.json({
        type: 'search',
        web: { results: [{ url: link, title: 'Public offline fixture' }] },
      });
    });
    let searched = false;
    let privateSource: string | undefined;
    let bDraft = '';
    let bCritique = '';
    const observedSearchPages: unknown[] = [];
    const s = await setup({
      webSearchFetch: searchFetch,
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        const prompt = request.input as string;
        if (prompt.includes('BEGIN_TASK_PACKET\n')) {
          const parent = JSON.parse(
            prompt.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
          );
          return response(
            proposal('candidate', 'Compare the sourced routes.', {
              dialogueUse: replayUse(parent.dialogueReports[0]),
            }),
          );
        }
        const packet = JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2));
        if (packet.userMessage) return response(replayRouting('EXPLORE'));
        if (packet.seat === 'A') observedSearchPages.push(packet.webSearchResults ?? []);
        if (packet.phase === 'DRAFT' && packet.seat === 'A' && !searched) {
          searched = true;
          return response({ search: { query, limit: 1 } });
        }
        if (packet.phase === 'DRAFT' && packet.seat === 'B' && !bDraft) bDraft = prompt;
        if (packet.phase === 'RESPOND' && packet.seat === 'B' && !bCritique) bCritique = prompt;
        if (packet.seat === 'A' && prompt.includes(link))
          privateSource ??= prompt.match(/"sourceId":"(web-search:[^"]+)"/)?.[1];
        const text =
          packet.seat === 'A' ? 'A public clue at ' + link : 'A separately derived view.';
        const source =
          packet.seat === 'A' &&
          privateSource &&
          packet.webSearchResults?.some(
            (item: { sourceId: string }) => item.sourceId === privateSource,
          )
            ? [privateSource]
            : [];
        return response(replaySpeech(packet, text, source, 4));
      },
    });
    await s.service.handle('desktop.configureWebSearch', { expectedRevision: null, apiKey: key });
    await s.service.handle('desktop.enableUserNetwork', {
      taskId: s.created.task.id,
      expectedRevision: (await s.state()).view.task.revision,
      domains: ['api.search.brave.com'],
    });
    await s.service.handle('desktop.startUserReasoning', {
      ...(await startInput(s)),
      maxCalls: 22,
      runPolicy: { maxSteps: 24 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 6 },
    });
    await s.service.drain();
    const local = await get(s);
    expect(searchFetch).toHaveBeenCalledTimes(1);
    expect(bDraft).not.toContain(link);
    expect(bDraft).not.toContain(key);
    expect(
      privateSource,
      JSON.stringify({
        reason: local.unit.reason,
        state: local.unit.state,
        tools: (await s.state()).toolRequests.map(({ state, reason, resultStatus, consumer }) => ({
          state,
          reason,
          resultStatus,
          consumer,
        })),
        observedSearchPages,
      }),
    ).toBeDefined();
    expect(privateSource).toMatch(/^web-search:tool-[a-f\d]+:[a-f\d]{64}$/);
    expect(JSON.parse(bCritique.slice(bCritique.indexOf('\n\n') + 2)).webSearchResults).toEqual([
      expect.objectContaining({ sourceId: privateSource }),
    ]);
    expect(local.unit.dialogue?.outcome).toMatchObject({
      kind: 'CONVERGED',
      report: {
        points: expect.arrayContaining([expect.objectContaining({ sources: [privateSource] })]),
      },
    });
    expect(local.unit.callsAllocated).toBe(18);
    expect((await s.state()).toolRequests).toContainEqual(
      expect.objectContaining({
        state: 'SUCCEEDED',
        webSearchRevision: 1,
        consumer: expect.objectContaining({ workUnitId: local.unit.workUnitId }),
      }),
    );
  });

  it('runs both bilateral seats with shared main history and stores their conditional report', async () => {
    const priorMainReply = 'Historic main answer: M03 was originally treated as independent.';
    const seatAFixture = 'A-DRAFT-FIXTURE M03 includes a shared constraint.';
    const seatBFixture = 'B-DRAFT-FIXTURE Integer planning remains a valid reference.';
    const bothDrafts = Promise.withResolvers<void>();
    let draftArrivals = 0;
    const calls: Array<{
      seat: 'A' | 'B';
      phase: string;
      request: string;
      instructions: string;
    }> = [];
    const s = await setup({
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          model: string;
          instructions?: string;
          system?: string;
          input?: string | unknown[];
          messages?: Array<{ content: string }>;
        };
        if (body.model === 'offline-reasoner') {
          const prompt = String(body.input);
          if (!prompt.includes('BEGIN_TASK_PACKET\n')) return response(replayRouting('EXPLORE'));
          const root = JSON.parse(
            prompt.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
          );
          return response(
            proposal(
              'candidate',
              priorMainReply,
              root.dialogueReports?.length
                ? { dialogueUse: replayUse(root.dialogueReports[0]) }
                : {},
            ),
          );
        }
        const seat = body.model === 'dialogue-a' ? 'A' : 'B';
        const result = (await get(s)).unit.dialogue!;
        calls.push({
          seat,
          phase: result.phase,
          request: JSON.stringify(body),
          instructions:
            body.instructions ??
            body.system ??
            (typeof body.input === 'string' ? body.input : (body.messages?.[0]?.content ?? '')),
        });
        if (result.round === 0) {
          if (++draftArrivals === 2) bothDrafts.resolve();
          // The first SDK request must still be outstanding when its peer arrives.
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error('Second draft did not start concurrently'));
            init?.signal?.addEventListener('abort', onAbort, { once: true });
            void bothDrafts.promise.then(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        const message =
          result.phase === 'DRAFT'
            ? seat === 'A'
              ? seatAFixture
              : seatBFixture
            : 'Use decomposition after coordinating the shared equipment.';
        const wire = typeof body.input === 'string' ? body.input : body.messages![0]!.content;
        const packet = JSON.parse(
          wire.startsWith('{') ? wire : wire.slice(wire.lastIndexOf('\n\n') + 2),
        );
        return providerResponse(
          seat === 'A' ? 'openai' : 'anthropic',
          body.model,
          replaySpeech(packet, message, [], 4),
        );
      },
    });
    await startRoot(s, 1);
    await s.service.drain();
    const a = await addReasoningModel(s, 'dialogue-a', 'openai', 10);
    const b = await addReasoningModel(s, 'dialogue-b', 'anthropic', 20);
    b.priceProfile = { ...b.priceProfile, requestShape: 'native-client-tools-v1' };
    await s.service.handle('desktop.startUserReasoning', {
      ...(await startInput(s)),
      maxCalls: 19,
      runPolicy: { maxSteps: 20 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 6, a, b },
    });
    await s.service.drain();
    const local = await get(s);
    expect(
      calls.map(({ phase }) => phase),
      JSON.stringify({
        unit: local.unit.state,
        reason: local.unit.reason,
        run: local.run?.reason,
        task: local.view.task.stopReason,
        operations: local.activeOperations,
      }),
    ).toEqual(Array.from({ length: 4 }, () => ['DRAFT', 'DRAFT', 'RESPOND', 'RESPOND']).flat());
    for (const [i, call] of calls.entries()) {
      expect(call.request).toContain(priorMainReply);
      expect(call.instructions).toContain('保持你自己的思考。');
      if (call.seat === 'B')
        expect(JSON.parse(call.request).system).toContain('保持你自己的思考。');
      if (i < 2) {
        expect(call.request).not.toContain(seatAFixture);
        expect(call.request).not.toContain(seatBFixture);
      } else {
        expect(call.request).toContain(seatAFixture);
        expect(call.request).toContain(seatBFixture);
      }
    }
    expect(local.unit.state).toBe('RETURNED');
    expect(local.unit.callsAllocated).toBe(17);
    expect(local.usage).toMatchObject({ spent: 250, reserved: 0, unknown: 0 });
    expect(local.unit.dialogue?.outcome).toMatchObject({
      kind: 'CONVERGED',
      report: {
        points: expect.arrayContaining([
          expect.objectContaining({ text: seatBFixture, status: 'CURRENT' }),
          expect.objectContaining({ conditions: ['Shared resource is exclusive'] }),
        ]),
        accepted: expect.arrayContaining([expect.stringContaining('#position')]),
      },
    });
    expect(s.fetch).toHaveBeenCalledTimes(19);
  });

  it.each(['continue', 'cancel'] as const)(
    'preserves the dispatched receipt across two funded corrections and can %s',
    async (action) => {
      const entering = Promise.withResolvers<void>();
      const releasing = Promise.withResolvers<void>();
      const corrections = ['两项工作使用同一台设备。', '两项工作的时间窗也重叠。'];
      const laterSeats = new Set<string>();
      const seenSupplements = new Map<string, Set<string>>();
      let inFlight: AbortSignal | null | undefined;
      let gated = false;
      let parent: ReplayHandoff | undefined;
      const s = await setup({
        requestTimeoutMs: 30_000,
        fetch: async (_url, init) => {
          const input = String(JSON.parse(String(init?.body)).input);
          if (input.includes('BEGIN_TASK_PACKET\n')) {
            const packet = JSON.parse(
              input.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
            );
            parent = packet.dialogueReports?.[0];
            return response(
              proposal(
                'candidate',
                parent ? '同一时段的共享设备要串行使用。' : '先核对设备约束。',
                parent ? { dialogueUse: replayUse(parent) } : {},
              ),
            );
          }
          const packet = JSON.parse(input.slice(input.lastIndexOf('\n\n') + 2));
          if ('userMessage' in packet)
            return response(
              packet.previousIntent
                ? {
                    intent: packet.previousIntent,
                    relation: 'CORRECTION',
                    affected: [],
                  }
                : replayRouting('DIAGNOSE'),
            );
          if (!gated) {
            gated = true;
            inFlight = init?.signal;
            entering.resolve();
            await releasing.promise;
            if (inFlight?.aborted) throw new DOMException('Cancelled by user', 'AbortError');
            return response(replaySpeech(packet, '过时的假设仍允许并行', [], 1));
          }
          laterSeats.add(packet.seat);
          const originals = seenSupplements.get(packet.seat) ?? new Set<string>();
          for (const item of packet.supplements) if (item.text) originals.add(item.text);
          seenSupplements.set(packet.seat, originals);
          const answer = replaySpeech(packet, '两项工作在重叠时间窗内独占同一台设备。', [], 1);
          answer.inputReplies = packet.requiredInputs.map((item: { id: string }) => ({
            supplementId: item.id,
            disposition: 'ACCEPT',
            reason: '按更正后的设备占有和时间窗逐项核对。',
          }));
          return response(answer);
        },
      });
      await startRoot(s, 1);
      await s.service.drain();
      const address = await startInput(s);
      await s.service.handle('desktop.startUserReasoning', {
        ...address,
        maxCalls: 16,
        runPolicy: { maxSteps: 18 },
        execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 3 },
      });
      await entering.promise;
      try {
        for (const message of corrections) {
          const { unit, allowedActions } = await get(s);
          expect(allowedActions.answerDelivery).toBe('DISCUSSION');
          await s.service.handle('desktop.controlUserReasoning', {
            taskId: unit.taskId,
            workUnitId: unit.workUnitId,
            action: 'ANSWER',
            message,
            expectedRevision: unit.revision,
            expectedEpoch: unit.epoch,
            messageId: randomUUID(),
            expectedAnswerDelivery: allowedActions.answerDelivery,
          });
          expect(inFlight?.aborted).toBe(false);
        }
        if (action === 'cancel') {
          const { unit } = await get(s);
          await s.service.handle('desktop.controlUserReasoning', {
            taskId: unit.taskId,
            workUnitId: unit.workUnitId,
            action: 'CANCEL',
            expectedRevision: unit.revision,
            expectedEpoch: unit.epoch,
          });
          expect(inFlight?.aborted).toBe(true);
        }
      } finally {
        releasing.resolve();
      }
      await s.service.drain();
      const current = await get(s);
      expect(current.unit.userMessages?.map((item) => item.text)).toEqual(corrections);
      if (action === 'cancel') {
        expect(current.unit.state).toBe('CANCELLED');
        expect(current.usage.unknown).toBe(10);
        expect(laterSeats.size).toBe(0);
        return;
      }
      expect(
        current.unit.state,
        JSON.stringify({ reason: current.unit.reason, run: current.run?.reason }),
      ).toBe('RETURNED');
      expect(current.unit.dialogue?.deliveredTurnId).toBeTruthy();
      expect(laterSeats).toEqual(new Set(['A', 'B']));
      for (const seen of seenSupplements.values()) expect(seen).toEqual(new Set(corrections));
      expect(parent?.report.supplements).toEqual(corrections);
      expect(JSON.stringify(parent)).not.toContain('过时的假设仍允许并行');
      expect(current.usage).toEqual({ spent: 70, reserved: 0, unknown: 0 });
      expect(s.fetch).toHaveBeenCalledTimes(9);
    },
    60_000,
  );

  it('checks the second bilateral seat before creating any run or calling the first seat', async () => {
    const s = await setup();
    const a = await addReasoningModel(s, 'dialogue-a', 'openai', 10);
    const b = await addReasoningModel(s, 'dialogue-b', 'anthropic', 20, false);
    const input: StartUserReasoningInput = {
      ...(await startInput(s)),
      maxCalls: 8,
      runPolicy: { maxSteps: 8 },
      execution: { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE', a, b },
    };
    expect(DesktopCallSchema.safeParse({ method: 'startUserReasoning', args: input }).success).toBe(
      true,
    );
    await expect(s.service.handle('desktop.startUserReasoning', input)).rejects.toThrow(
      'REASONING_START_REJECTED:CREDENTIAL_UNAVAILABLE',
    );
    expect(s.fetch).not.toHaveBeenCalled();
    expect((await s.state()).run).toBeNull();
  });

  it.each([false, true])(
    'uses the saved solver once even when the legacy critic credential is missing (%s)',
    async (missingCriticCredential) => {
      const models: string[] = [];
      const s = await setup({
        fetch: async (_url, init) => {
          const { model } = JSON.parse(String(init?.body));
          models.push(model);
          return providerResponse(
            'openai',
            model,
            proposal('candidate', 'Initial conditional derivation.', { reasoningReport: report }),
          );
        },
      });
      const input = await pipelineInput(s, { rounds: 2, missingCriticCredential });
      await s.service.handle('desktop.startUserReasoning', input);
      await s.service.drain();
      const local = await get(s);
      expect(models).toEqual(['local-solver']);
      expect(local.unit).toMatchObject({ state: 'RETURNED', waitReason: null, callsAllocated: 1 });
      expect(local.unit.executionPlan).toBeUndefined();
      expect(local.usage).toMatchObject({ spent: 10, unknown: 0, reserved: 0 });
      await s.service.handle('desktop.startUserReasoning', input);
      await s.service.drain();
      expect(models).toHaveLength(1);
    },
  );
});
async function startInput(
  s: Awaited<ReturnType<typeof setup>>,
  workUnitId = 'derive-once',
): Promise<StartUserReasoningInput> {
  const current = await s.state();
  return {
    taskId: current.view.task.id,
    workUnitId,
    expectedRevision: current.view.task.revision,
    expectedRunId: current.run?.id ?? null,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    question: 'Derive the missing intermediate bound under assumption A.',
    target: { kind: 'ROOT' },
    maxCalls: 4,
    ...(current.run?.state === 'ACTIVE' ? {} : { runPolicy: { maxSteps: 4 } }),
  };
}
async function get(s: Awaited<ReturnType<typeof setup>>, workUnitId = 'derive-once') {
  return (await s.service.handle('desktop.getUserReasoning', {
    taskId: s.created.task.id,
    workUnitId,
  })) as UserReasoningView;
}

async function configurePolicy(
  s: Awaited<ReturnType<typeof setup>>,
  mode: 'OFF' | 'MANUAL' | 'AUTO',
  maxAutoMicroUsd = 20,
) {
  return (await s.service.handle('desktop.configureUserReasoningPolicy', {
    taskId: s.created.task.id,
    expectedRevision: (await s.state()).view.task.revision,
    mode,
    maxAutoMicroUsd,
    reason: 'Authorize only the bounded offline diagnostic policy.',
  })) as UserReasoningPolicyView;
}

async function triggers(s: Awaited<ReturnType<typeof setup>>) {
  return (await s.service.handle('desktop.getUserReasoningTriggers', {
    taskId: s.created.task.id,
  })) as UserReasoningTriggersPage;
}

async function startRoot(s: Awaited<ReturnType<typeof setup>>, maxSteps = 6) {
  return s.service.handle('desktop.startUserTask', {
    taskId: s.created.task.id,
    expectedRevision: (await s.state()).view.task.revision,
    maxSteps,
  });
}

const dialogueFunction = 'horae_request_dialogue';
function nativeDialogueArguments() {
  return {
    question: 'Should the two jobs run together on this equipment?',
    reason: 'Overlapping reservations change whether the second job can start.',
    dialogue: {
      purpose: 'EXPLORE',
      dependsOnResult: true,
      intent: replayIntent('EXPLORE'),
      alternatives: ['Serialize overlapping reservations', 'Run disjoint reservations together'],
    },
  };
}
function functionItem(callId: string, name: string, args: unknown) {
  return {
    type: 'function_call',
    id: 'fc-' + callId,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
  };
}
interface NativeRequestBody {
  model: string;
  tools?: { name: string }[];
  input: { role?: string; content?: string; type?: string; call_id?: string; output?: string }[];
}
interface AnthropicDialogueBody {
  model: string;
  system: string;
  tools?: { name: string; input_schema: { properties: Record<string, unknown> } }[];
  messages: {
    role: string;
    content:
      | string
      | { type: string; id?: string; tool_use_id?: string; content?: string; is_error?: boolean }[];
  }[];
}
it('regenerates a truncated Anthropic workspace edit and pairs only the successful write', async () => {
  const rootPath = mkdtempSync(join(tmpdir(), 'horae-reasoning-control-project-'));
  directories.push(rootPath);
  writeFileSync(join(rootPath, 'original.tex'), 'Original content');
  const target = join(rootPath, 'draft.tex');
  const content = 'A complete new document.\n';
  const rounds: AnthropicDialogueBody[] = [];
  const fileSeen: boolean[] = [];
  const s = await setup({
    nativeRoot: true,
    rootProvider: 'anthropic',
    mode: 'general',
    goal: 'Create a separate draft.tex file and preserve original.tex.',
    fetch: async (_url, init) => {
      const body: AnthropicDialogueBody = JSON.parse(String(init?.body));
      rounds.push(body);
      fileSeen.push(existsSync(target));
      if (rounds.length === 1)
        return providerResponse('anthropic', body.model, null, {
          id: 'discarded-partial-write',
          name: 'workspace_edit',
          truncatedInput: '{"edits":[{"op":"create","path":"draft.tex","content":"HALF_WRITE',
        });
      if (rounds.length === 2) {
        const wire = body.messages.at(-1)!.content;
        if (typeof wire !== 'string') throw new Error('Missing current workspace packet');
        const packet = JSON.parse(wire);
        return providerResponse(
          'anthropic',
          body.model,
          {
            expectedRevisionHash: packet.workspaceAccess.revisionHash,
            edits: [{ op: 'create', path: 'draft.tex', expectedHash: null, content }],
          },
          { id: 'complete-write', name: 'workspace_edit' },
        );
      }
      return providerResponse('anthropic', body.model, proposal('candidate', 'Created draft.tex.'));
    },
  });
  const taskId = s.created.task.id;
  const snapshot = (await s.service.handle('desktop.importProjectSnapshot', { rootPath })) as {
    id: string;
  };
  await s.service.handle('desktop.bindUserProject', {
    taskId,
    snapshotId: snapshot.id,
    expectedRevision: (await s.state()).view.task.revision,
  });
  await s.service.handle('desktop.enableUserWorkspace', {
    taskId,
    expectedRevision: (await s.state()).view.task.revision,
  });
  const initial = (await s.state()).workspace!;
  await startRoot(s);
  await s.service.drain();
  const state = await s.state();
  expect(rounds, JSON.stringify(state.run)).toHaveLength(3);
  expect(rounds[0]!.tools?.map((t) => t.name)).toContain('workspace_edit');
  expect(rounds[0]!.system).not.toContain('WRITE_RECOVERY');
  expect(rounds[1]!.system).toContain('WRITE_RECOVERY');
  expect(rounds[2]!.system).not.toContain('WRITE_RECOVERY');
  expect(JSON.stringify([rounds, state.messages])).not.toMatch(
    /HALF_WRITE|discarded-partial-write/,
  );
  expect(fileSeen).toEqual([false, false, true]);
  expect(readFileSync(target, 'utf8')).toBe(content);
  expect(readFileSync(join(rootPath, 'original.tex'), 'utf8')).toBe('Original content');
  expect(state.workspace!.sequence).toBe(initial.sequence + 1);
  expect(state.run?.reason).toBe('DELIVERED');
  expect(state.view.budget).toMatchObject({ spent: 30, reserved: 0, unknown: 0 });
  expect(state.toolRequests).toMatchObject([
    { state: 'SUCCEEDED', call: { name: 'workspace.edit' } },
  ]);
  const paired = rounds[2]!.messages.flatMap((m) =>
    typeof m.content === 'string' ? [] : m.content,
  );
  expect(paired.filter((m) => m.type === 'tool_use').map((m) => m.id)).toEqual(['complete-write']);
  const results = paired.filter((m) => m.type === 'tool_result');
  expect(results).toMatchObject([{ tool_use_id: 'complete-write', is_error: false }]);
  expect(JSON.parse(results[0]!.content!).payload).toMatchObject({
    nextRevisionHash: state.workspace!.revisionHash,
    changes: [{ path: 'draft.tex', afterHash: createHash('sha256').update(content).digest('hex') }],
  });
  await s.client.close();
  const store = openStore(s.directory);
  try {
    const failed = store.getRecord('model-result', state.turns[0]!.operationId);
    expect(failed).toMatchObject({
      terminal: true,
      reason: 'truncated',
      nativeWriteTruncated: true,
    });
    expect(failed).not.toHaveProperty('nativeCompletionHash');
    expect(failed).not.toHaveProperty('candidateArtifactHash');
  } finally {
    store.close();
  }
});

async function enableNativeDialogue(s: Awaited<ReturnType<typeof setup>>, maxDiscussionRounds = 1) {
  return s.service.handle('desktop.configureUserReasoningPolicy', {
    taskId: s.created.task.id,
    expectedRevision: (await s.state()).view.task.revision,
    mode: 'AUTO',
    reason: 'Compare the independent scheduling decisions in this offline fixture.',
    dialogue: { enabled: true, maxDiscussionRounds, maxCalls: 12, maxBudgetMicroUsd: 150 },
  });
}

describe('native AUTO dialogue function through the real actor and offline SDK', () => {
  it.each(['CONVERGED', 'LIMITED'] as const)(
    'opens one work unit and pairs the request and final delivery of a %s report',
    async (completion) => {
      const roots: AnthropicDialogueBody[] = [];
      const seats: string[] = [];
      const seatTools: string[] = [];
      const reports: ReplayHandoff[] = [];
      const answer =
        completion === 'LIMITED' ? '双方已确认这个排程。' : '只有两个时段确实分开，才能并行安排。';
      const callId = 'report-answer';
      const s = await setup({
        nativeRoot: true,
        rootProvider: 'anthropic',
        fetch: async (_url, init) => {
          const body: AnthropicDialogueBody = JSON.parse(String(init?.body));
          const wire = body.messages.at(-1)!.content;
          if (typeof wire !== 'string')
            throw new Error('The current packet must follow all paired tool results');
          const packet = JSON.parse(
            wire.startsWith('{') ? wire : wire.slice(wire.lastIndexOf('\n\n') + 2),
          );
          if (packet.seat) {
            seats.push(packet.seat);
            seatTools.push(...(body.tools ?? []).map((tool) => tool.name));
            return providerResponse(
              'anthropic',
              body.model,
              replaySpeech(
                packet,
                'An overlapping slot requires serial scheduling.',
                [],
                completion === 'LIMITED' ? 4 : 1,
              ),
            );
          }
          roots.push(body);
          if (roots.length === 1)
            return providerResponse('anthropic', body.model, nativeDialogueArguments(), {
              id: 'request-pair',
              name: dialogueFunction,
            });
          const handoff = packet.dialogueReports?.[0] as ReplayHandoff | undefined;
          if (!handoff) throw new Error('The parent was not given the sealed report');
          reports.push(handoff);
          const { workUnitId: _unit, reportArtifactHash: _hash, ...use } = replayUse(handoff);
          const reportRef = body.system.match(/^HORAE_REPORT_RECEIPT_V1 (R-[0-9a-f]{12})$/m)![1];
          return providerResponse(
            'anthropic',
            body.model,
            {
              message: answer,
              // Deliberately overstate use of a limited report to exercise the optional attribution.
              dialogueUse: {
                ...use,
                reportRef,
                decision: completion === 'LIMITED' ? 'USED' : use.decision,
              },
            },
            {
              id: callId,
              name: NATIVE_REPORT_DELIVERY_FUNCTION,
            },
          );
        },
      });
      await enableNativeDialogue(s);
      await startRoot(s, 16);
      await s.service.drain();
      const declaration = roots[0]?.tools?.find((tool) => tool.name === dialogueFunction);
      expect(declaration?.input_schema.properties).toMatchObject({
        question: {},
        reason: {},
        dialogue: {},
      });
      expect(declaration!.input_schema.properties).not.toHaveProperty('premiseVersion');
      expect(seats[0]).toBe('A');
      expect(seats).toContain('B');
      expect(seatTools).not.toContain(dialogueFunction);
      expect(seatTools).not.toContain(NATIVE_REPORT_DELIVERY_FUNCTION);
      const { triggers: history } = await triggers(s);
      expect(
        history,
        JSON.stringify({
          roots: roots.length,
          reports: reports.map((item) => [item.report.completion, item.report.stage?.state]),
          run: (await s.state()).run,
        }),
      ).toHaveLength(1);
      expect(history[0]).toMatchObject({ status: 'DIALOGUE_DELIVERED' });
      const unit = (await get(s, history[0]!.workUnitId!)).unit;
      const state = await s.state();
      expect(unit.origin).toBe('AUTO');
      const issued = state.turns.find((turn) => history[0]!.sourceTurnIds.includes(turn.id));
      expect(history[0]!.sourceArtifactHashes).toContain(issued!.responseArtifactHash);
      expect(unit.dialogue?.deliveredTurnId).toBe(state.messages.at(-1)?.turnId);
      expect(roots).toHaveLength(2);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.report.completion).toBe(completion);
      expect(roots[0]?.tools?.map((entry) => entry.name)).not.toContain(
        NATIVE_REPORT_DELIVERY_FUNCTION,
      );
      expect(roots[1]?.tools?.map((entry) => entry.name)).toEqual(
        expect.arrayContaining([
          NATIVE_REPORT_DELIVERY_FUNCTION,
          nativeToolWireName('agent.delegate'),
        ]),
      );
      expect(state.messages.at(-1)).toMatchObject({
        role: 'assistant',
        kind: 'answer',
        excerpt: answer,
      });
      const expectedUse = replayUse(reports[0]!);
      if (completion === 'LIMITED') expect(unit.dialogue?.directed?.use).toBeUndefined();
      else expect(unit.dialogue?.directed?.use).toMatchObject(expectedUse);
      const items = roots[1]!.messages.flatMap((message) =>
        typeof message.content === 'string' ? [] : message.content,
      );
      expect(items.filter((item) => item.type === 'tool_use').map((item) => item.id)).toEqual([
        'request-pair',
      ]);
      const receipts = items.filter((item) => item.type === 'tool_result');
      expect(receipts).toEqual([
        expect.objectContaining({ tool_use_id: 'request-pair', is_error: false }),
      ]);
      expect(JSON.parse(receipts[0]!.content!)).toMatchObject({
        status: 'STARTED',
        workUnitId: unit.workUnitId,
      });
      expect(state.run?.reason).toBe('DELIVERED');
      await s.client.close();
      const store = openStore(s.directory);
      try {
        const delivered = state.turns.find((turn) => turn.id === unit.dialogue!.deliveredTurnId)!;
        expect(
          store.db
            .prepare(
              "SELECT 1 FROM events WHERE task_id=? AND type='NativeToolRefused' AND json_extract(json, '$.turnId')=?",
            )
            .get(s.created.task.id, delivered.id),
        ).toBeUndefined();
        const result = store.getRecord<{
          nativeCompletionHash: string;
          candidateArtifactHash: string;
        }>('model-result', delivered.operationId)!;
        const read = (hash: string) =>
          JSON.parse(readFileSync(join(s.directory, 'artifacts', hash), 'utf8'));
        const original = read(result.nativeCompletionHash);
        expect(original.calls).toMatchObject([
          {
            id: callId,
            name: NATIVE_REPORT_DELIVERY_FUNCTION,
            arguments: {
              message: answer,
              dialogueUse: { decision: completion === 'LIMITED' ? 'USED' : expectedUse.decision },
            },
          },
        ]);
        const normalized = read(result.candidateArtifactHash);
        expect(normalized).toMatchObject({
          kind: 'candidate',
          message: answer,
          dialogueUse: { reportArtifactHash: reports[0]!.reportArtifactHash },
        });
        expect(read(unit.dialogue!.reportArtifactHash!)).toMatchObject({ completion });
        expect(read(delivered.requestArtifactHash)).toMatchObject({
          turnId: delivered.id,
          request: { native: { provider: 'anthropic' } },
        });
        const delivery = nativeReportDeliveryResult(
          store,
          s.created.task.id,
          unit.dialogue!.deliveredTurnId!,
          callId,
          normalized,
        );
        expect(delivery).toEqual({
          callId,
          failed: false,
          content: expect.any(String),
        });
        expect(JSON.parse(delivery.content)).toEqual({
          status: 'DELIVERED',
          messageId: state.messages.at(-1)?.id,
        });
      } finally {
        store.close();
      }
    },
    60_000,
  );

  it.each(['compare the schedules', 'show the JSON example'] as const)(
    'keeps an exact frozen request in a plain text message inert when asked to %s',
    async (userIntent) => {
      const asDocument = userIntent === 'show the JSON example';
      let original = '',
        premise = '',
        declared = false;
      const s = await setup({
        nativeRoot: true,
        goal: asDocument
          ? '请完整展示双席请求的 JSON 示例，保留原文。'
          : '请让两位助手比较这两个排程。',
        fetch: async (_url, init) => {
          const body: NativeRequestBody = JSON.parse(String(init?.body));
          if (original) return response('The scheduling comparison has not run.');
          declared = !!body.tools?.some((tool) => tool.name === dialogueFunction);
          premise = JSON.parse(body.input.at(-1)!.content!).dialogueRequest.consumer.premiseVersion;
          original = JSON.stringify(
            proposal('request_reasoning', 'Review the two schedules.', {
              requestReasoning: { ...nativeDialogueArguments(), premiseVersion: premise },
            }),
          );
          return response(original, body.model, [
            {
              type: 'message',
              id: 'plain-output',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: original, annotations: [] }],
            },
          ]);
        },
      });
      await enableNativeDialogue(s);
      await startRoot(s, 10);
      await s.service.drain();
      expect(declared).toBe(true);
      expect(premise).toMatch(/^[a-f0-9]{64}$/);
      const state = await s.state();
      const replies = state.messages.filter((message) => message.role === 'assistant');
      const units = (await s.service.handle('desktop.listUserReasoning', {
        taskId: s.created.task.id,
      })) as UserReasoningList;
      expect(units.total).toBe(0);
      expect((await triggers(s)).total).toBe(0);
      const originalHash = createHash('sha256').update(original).digest('hex');
      expect(readFileSync(join(s.directory, 'artifacts', originalHash), 'utf8')).toBe(original);
      expect(state.run?.reason).toBe('DELIVERED');
      expect(state.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
      expect(replies).toMatchObject([{ kind: 'answer', artifactHash: originalHash }]);
      expect(s.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['disabled', 'forged premise', 'expired policy', 'mixed batch'] as const)(
    'rejects the call for %s without executing either action and pairs each original call ID',
    async (scenario) => {
      const roots: NativeRequestBody[] = [];
      const calls = [
        functionItem('declined-request', dialogueFunction, {
          ...nativeDialogueArguments(),
          ...(scenario === 'forged premise' ? { premiseVersion: 'forged' } : {}),
        }),
      ];
      if (scenario === 'mixed batch')
        calls.push(
          functionItem('second-action', nativeToolWireName('agent.delegate'), {
            goal: 'Review the timing of the two jobs.',
            budgetLimit: 100,
            maxSteps: 2,
            timeoutMs: 120000,
          }),
        );
      let expireIssuedOffer: (() => Promise<unknown>) | undefined;
      const s = await setup({
        nativeRoot: true,
        fetch: async (_url, init) => {
          const body: NativeRequestBody = JSON.parse(String(init?.body));
          roots.push(body);
          if (roots.length > 1) return response('No independent scheduling review was run.');
          await expireIssuedOffer?.();
          return response('', body.model, calls);
        },
      });
      if (scenario !== 'disabled') await enableNativeDialogue(s);
      if (scenario === 'expired policy') expireIssuedOffer = () => enableNativeDialogue(s, 2);
      await startRoot(s, 16);
      await s.service.drain();
      expect(roots[0]?.tools?.some((tool) => tool.name === dialogueFunction) ?? false).toBe(
        scenario !== 'disabled',
      );
      if (scenario === 'mixed batch')
        expect(roots[0]?.tools?.map((tool) => tool.name)).toContain(calls[1]!.name);
      expect(roots).toHaveLength(2);
      const replay = roots[1]!.input;
      expect(
        replay.filter((item) => item.type === 'function_call').map((item) => item.call_id),
      ).toEqual(calls.map((call) => call.call_id));
      const receipts = replay.filter((item) => item.type === 'function_call_output');
      expect(receipts.map((item) => item.call_id)).toEqual(calls.map((call) => call.call_id));
      const outcomes = receipts.map((receipt) => JSON.parse(receipt.output!));
      const refused = {
        disabled: { status: 'TOOL_NOT_ADVERTISED' },
        'forged premise': {
          status: 'INVALID_REQUEST',
          reason: expect.stringContaining('INVALID_ARGUMENTS'),
        },
        'expired policy': {
          status: 'NOT_STARTED',
          reason: 'REASONING_DIALOGUE_REQUEST_NOT_OFFERED',
        },
        'mixed batch': { status: 'INVALID_REQUEST', reason: expect.stringContaining('alone') },
      };
      expect(outcomes[0]).toMatchObject(refused[scenario]);
      if (scenario === 'mixed batch')
        // The delegate arguments are valid. The dialogue call must run alone.
        // Tell the model this sibling did not run, preserving the cause.
        expect(outcomes[1]).toMatchObject({
          status: 'BATCH_ABORTED',
          tool: calls[1]!.name,
          executed: false,
          batchReason: expect.stringContaining('alone'),
        });
      const units = (await s.service.handle('desktop.listUserReasoning', {
        taskId: s.created.task.id,
      })) as UserReasoningList;
      expect(units.total).toBe(0);
      const state = await s.state();
      expect(state.toolRequests).toHaveLength(0);
      expect(state.run?.reason).toBe('DELIVERED');
    },
  );
});

describe('bounded AUTO through the real actor and offline SDK', () => {
  it.each([
    'bound',
    'different premise',
    'no offer',
    'requested JSON',
    'quoted statement',
    'future version',
  ] as const)(
    'settles ordinary mixed dialogue text with a %s request without executing it',
    async (binding) => {
      let original = '';
      const s = await setup({
        nativeRoot: true,
        ...(binding === 'requested JSON'
          ? { goal: 'Show the JSON protocol example with its original introductory text.' }
          : {}),
        fetch: async (_url, init) => {
          const body: NativeRequestBody = JSON.parse(String(init?.body));
          const packet = JSON.parse(body.input.at(-1)!.content!);
          const premiseVersion =
            binding === 'different premise'
              ? 'f'.repeat(64)
              : (packet.dialogueRequest?.consumer.premiseVersion ?? 'a'.repeat(64));
          const request = proposal('request_reasoning', 'Review competing time slots.', {
            ...(binding === 'future version' ? { version: 2 } : {}),
            requestReasoning: { ...nativeDialogueArguments(), premiseVersion },
          });
          original =
            (binding === 'quoted statement'
              ? 'She said “I will ask both assistants.”\n\n'
              : 'The two jobs share one machine. I will ask both assistants.\n\n') +
            JSON.stringify(request);
          return response(original, body.model, [
            {
              type: 'message',
              id: 'mixed-output',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: original, annotations: [] }],
            },
          ]);
        },
      });
      if (binding !== 'no offer') await enableNativeDialogue(s);
      await startRoot(s, 9);
      await s.service.drain();
      const state = await s.state();
      expect(s.fetch).toHaveBeenCalledTimes(1);
      expect((await triggers(s)).triggers).toHaveLength(0);
      const turn = state.turns.at(-1)!;
      const artifactHash = createHash('sha256').update(original).digest('hex');
      expect(turn.responseArtifactHash).toBe(artifactHash);
      const replies = state.messages.filter((m) => m.role === 'assistant');
      expect(state.run?.reason).toBe('DELIVERED');
      expect(replies).toMatchObject([{ kind: 'answer', artifactHash }]);
    },
  );

  it('auto-dispatches both seats and gives only one report to the owning root conversation', async () => {
    const reportText = 'The two routes only differ once the shared constraint binds.';
    const rootPackets: Array<{
      dialogueRequest?: { consumer: { premiseVersion: string } };
      dialogueReports?: ReplayHandoff[];
    }> = [];
    const s = await setup({
      fetch: async (_url, init) => {
        const current = JSON.parse(String(init?.body)) as { input: string };
        if (current.input.startsWith('保持你自己的思考。')) {
          const packet = JSON.parse(current.input.slice(current.input.lastIndexOf('\n\n') + 2));
          return response(replaySpeech(packet, reportText, [], 4));
        }
        const rootPacket = JSON.parse(
          current.input.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
        ) as (typeof rootPackets)[number];
        rootPackets.push(rootPacket);
        if (rootPackets.length === 1)
          return response(
            proposal('request_reasoning', 'Compare the two research routes.', {
              requestReasoning: {
                question: 'Which of the two routes applies when capacity binds?',
                reason: 'A concrete unresolved constraint changes the two routes.',
                premiseVersion: rootPacket.dialogueRequest!.consumer.premiseVersion,
                dialogue: {
                  purpose: 'EXPLORE',
                  dependsOnResult: true,
                  intent: replayIntent('EXPLORE'),
                  alternatives: ['Serialize shared capacity', 'Partition independent capacity'],
                },
              },
            }),
          );
        if (rootPackets.length === 2)
          return response(
            proposal('progress', 'Apply the conditional comparison to the original question.'),
          );
        return response(
          proposal('candidate', 'Conditional comparison delivered back to the owner.', {
            dialogueUse: replayUse(rootPacket.dialogueReports![0]!),
          }),
        );
      },
    });
    await s.service.handle('desktop.configureUserReasoningPolicy', {
      taskId: s.created.task.id,
      expectedRevision: (await s.state()).view.task.revision,
      mode: 'AUTO',
      reason: 'Enable the authorized bounded dialogue for this offline test.',
      dialogue: { enabled: true, maxDiscussionRounds: 6, maxCalls: 18, maxBudgetMicroUsd: 180 },
    });
    await startRoot(s, 20);
    await s.service.drain();
    expect(s.fetch).toHaveBeenCalledTimes(19);
    expect(rootPackets).toHaveLength(3);
    expect(rootPackets[0]!.dialogueReports ?? []).toHaveLength(0);
    expect(rootPackets[1]!.dialogueReports).toHaveLength(1);
    expect(rootPackets[1]!.dialogueReports?.[0]?.report.stage).toMatchObject({
      state: 'READY',
      proposal: { actionKind: 'COMPARE' },
    });
    expect(JSON.stringify(rootPackets[1]!.dialogueReports)).toContain(reportText);
    expect(rootPackets[2]!.dialogueReports).toEqual(rootPackets[1]!.dialogueReports);
    const history = await triggers(s);
    expect(history.triggers[0]?.status).toBe('DIALOGUE_DELIVERED');
    const unit = await get(s, history.triggers[0]!.workUnitId!);
    expect(unit.unit.dialogue?.deliveredTurnId).toBeDefined();
    expect(unit.usage).toEqual({ spent: 160, reserved: 0, unknown: 0 });
  });

  it('saves and replays policy without credentials, scheduling, a new run or API calls', async () => {
    const s = await setup({ native: false });
    const initial = (await s.service.handle('desktop.getUserReasoningPolicy', {
      taskId: s.created.task.id,
    })) as UserReasoningPolicyView;
    expect(initial.policy.mode).toBe('MANUAL');
    const input = {
      taskId: s.created.task.id,
      expectedRevision: initial.view.task.revision,
      mode: 'AUTO',
      reason: 'Store an authorization; do not start work.',
    };
    expect(
      DesktopCallSchema.safeParse({ method: 'configureUserReasoningPolicy', args: input }).success,
    ).toBe(true);
    const configured = (await s.service.handle(
      'desktop.configureUserReasoningPolicy',
      input,
      'same-policy',
    )) as UserReasoningPolicyView;
    const replay = (await s.service.handle(
      'desktop.configureUserReasoningPolicy',
      input,
      'same-policy',
    )) as UserReasoningPolicyView;
    expect(replay.policy).toEqual(configured.policy);
    expect(replay.policy.revision).toBe(1);
    expect(replay.policy.limits.maxAdditionalModelCalls).toBe(2);
    const state = await s.state();
    expect(state.run).toBeNull();
    expect(state.view.operations).toEqual([]);
    expect(state.view.budget.spent).toBe(0);
    expect((await triggers(s)).total).toBe(0);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it.each(['OFF', 'MANUAL'] as const)('retains the root repetition breaker in %s', async (mode) => {
    const s = await setup({
      fetch: async () => response(proposal('progress', 'Unchanged root progress.')),
    });
    await configurePolicy(s, mode);
    await startRoot(s, 13);
    await s.service.drain();
    const state = await s.state();
    // Twelve identical proposals is the point the breaker fires; before that the
    // model only gets nudged, so a long run is not cut short by one loop.
    expect(state.run?.reason).toBe('REPEATED_PROPOSAL');
    expect(state.run?.state).toBe('STOPPED');
    expect(s.fetch).toHaveBeenCalledTimes(12);
    expect((await triggers(s)).total).toBe(0);
    expect(state.reasoningAdvisories).toEqual([]);
  });

  it('uses exactly one helper plus one root disposition in the same run and ledger, with no automatic PASS', async () => {
    let calls = 0;
    const prompts: string[] = [];
    const s = await setup({
      fetch: async (_url, init) => {
        prompts.push(String(init?.body));
        calls++;
        if (calls <= 2) return response(proposal('progress', 'Unchanged root progress.'));
        if (calls === 3)
          return response(
            proposal('candidate', 'Check the finite-domain hypothesis.', {
              reasoningReport: report,
            }),
          );
        const advisory = (await s.state()).reasoningAdvisories[0]!;
        return response(
          proposal('candidate', 'Conditional root result for independent review.', {
            reasoningDisposition: {
              workUnitId: advisory.workUnitId,
              workUnitEpoch: advisory.workUnitEpoch,
              reportArtifactHash: advisory.reportArtifactHash,
              decision: 'USE_AS_HYPOTHESIS',
              reason: 'Use it conditionally, with assumption A still unproved.',
            },
          }),
        );
      },
    });
    await configurePolicy(s, 'AUTO');
    await startRoot(s);
    await s.service.drain();
    const state = await s.state(),
      history = await triggers(s);
    expect(s.fetch).toHaveBeenCalledTimes(4);
    expect(state.run?.stepsAllocated).toBe(4);
    expect(state.view.budget).toMatchObject({ spent: 40, reserved: 0, unknown: 0 });
    expect(await s.client.list()).toHaveLength(1);
    expect(history.triggers).toHaveLength(1);
    expect(history.triggers[0]).toMatchObject({
      status: 'DISPOSITIONED',
      reason: 'USE_AS_HYPOTHESIS',
      runId: state.run!.id,
    });
    expect(history.triggers[0]!.sourceTurnIds).toHaveLength(2);
    const unit = await get(s, history.triggers[0]!.workUnitId!);
    expect(unit.unit.sourceRunId).toBe(state.run!.id);
    expect(unit.unit.checks).toEqual([]);
    expect(unit.autoAdvisory).toMatchObject({
      assurance: 'UNVERIFIED_ADVISORY',
      checkCoverage: 'NONE',
      status: 'DISPOSITIONED',
    });
    expect(unit.handoffs).toEqual([]);
    expect(unit.adoptions).toEqual([]);
    // The root candidate is delivered immediately; no review gate is left open.
    expect(state.view.task.status).toBe('READY');
    expect(state.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(state.state.candidate).toBeNull();
    expect(state.reviews).toEqual([]);
    expect(prompts[2]).toContain('UNVERIFIED_ADVISORY');
    expect(prompts[3]).toContain(unit.autoAdvisory!.reportArtifactHash);
    expect(prompts[3]).toContain('A is an assumption supplied for this offline fixture.');
  });

  it.each([
    {
      label: 'step allowance',
      maxSteps: 4,
      maxAutoMicroUsd: 20,
      reason: 'EXISTING_RUN_ALLOWANCE_REQUIRED',
    },
    {
      label: 'diagnostic sublimit',
      maxSteps: 6,
      maxAutoMicroUsd: 10,
      reason: 'AUTO_BUDGET_PROTECTED',
    },
  ])(
    'does not extend $label to force a diagnostic',
    async ({ maxSteps, maxAutoMicroUsd, reason }) => {
      const s = await setup({
        fetch: async () => response(proposal('progress', 'Unchanged root progress.')),
      });
      await configurePolicy(s, 'AUTO', maxAutoMicroUsd);
      await startRoot(s, maxSteps);
      await s.service.drain();
      // The repetition breaker now fires at twelve, so the run ends on the step
      // allowance the caller set. What this case is about is unchanged: the AUTO
      // trigger must be *skipped*, never granted extra allowance to force a
      // diagnostic.
      expect(s.fetch).toHaveBeenCalledTimes(maxSteps);
      const state = await s.state();
      expect(state.run?.reason).toBe('STEP_LIMIT');
      expect((await triggers(s)).triggers[0]).toMatchObject({
        status: 'SKIPPED',
        workUnitId: null,
        reason,
      });
      expect(state.reasoningAdvisories).toEqual([]);
    },
  );

  it('blocks a root candidate without the exact report disposition instead of declaring completion', async () => {
    let calls = 0;
    const s = await setup({
      fetch: async () => {
        calls++;
        if (calls <= 2) return response(proposal('progress', 'Unchanged root progress.'));
        if (calls === 3)
          return response(
            proposal('candidate', 'A scoped suggestion.', { reasoningReport: report }),
          );
        return response(proposal('candidate', 'I am done, with no report disposition.'));
      },
    });
    await configurePolicy(s, 'AUTO');
    await startRoot(s);
    await s.service.drain();
    const state = await s.state();
    expect(s.fetch).toHaveBeenCalledTimes(4);
    expect(state.run?.reason).toBe('REASONING_DISPOSITION_REQUIRED');
    expect(state.run?.state).toBe('STOPPED');
    expect(state.view.task.status).not.toBe('ACCEPTED');
    expect(state.state.candidate).toBeNull();
  });

  it.each([3, 4])(
    'turning AUTO off aborts only its current operation at call %s and preserves UNKNOWN billing',
    async (blockedCall) => {
      let calls = 0,
        entered!: () => void,
        aborted = false;
      const dispatched = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const s = await setup({
        fetch: async (_url, init) => {
          calls++;
          if (calls < 3) return response(proposal('progress', 'Unchanged root progress.'));
          if (calls < blockedCall)
            return response(
              proposal('candidate', 'A scoped suggestion.', { reasoningReport: report }),
            );
          entered();
          await new Promise<void>((resolve) => {
            const cancel = () => {
              aborted = true;
              resolve();
            };
            if (init?.signal?.aborted) cancel();
            else init?.signal?.addEventListener('abort', cancel, { once: true });
          });
          throw new DOMException('Cancelled AUTO fixture', 'AbortError');
        },
      });
      await configurePolicy(s, 'AUTO');
      await startRoot(s);
      await dispatched;
      const before = await s.state();
      const input = {
        taskId: s.created.task.id,
        expectedRevision: before.view.task.revision,
        mode: 'OFF',
        reason: 'Withdraw only AUTO permission.',
      };
      const policy = (await s.service.handle(
        'desktop.configureUserReasoningPolicy',
        input,
        'off-once',
      )) as UserReasoningPolicyView;
      await s.service.drain();
      expect(aborted).toBe(true);
      expect(policy.effect?.operationIds.length).toBeGreaterThan(0);
      const state = await s.state();
      expect(state.run?.id).toBe(before.run!.id);
      expect(state.view.task.status).not.toBe('CANCELLED');
      expect(state.view.budget.spent).toBe((blockedCall - 1) * 10);
      expect(state.view.budget.unknown).toBe(10);
      expect(state.view.operations.filter((o) => o.status === 'UNKNOWN')).toHaveLength(1);
      await s.service.handle('desktop.configureUserReasoningPolicy', input, 'off-once');
      await s.service.drain();
      expect(s.fetch).toHaveBeenCalledTimes(blockedCall);
      const unit = await get(s, (await triggers(s)).triggers[0]!.workUnitId!);
      expect(unit.unit.state).toBe('CANCELLED');
      expect(unit.unit.checks).toEqual([]);
    },
  );
});

describe('reasoning subprocess across the real control actor and offline SDK', () => {
  it('keeps the delivered root and single ledger through multiple turns, human checking and explicit adoption', async () => {
    const s = await setup();
    await s.service.handle('desktop.startUserTask', {
      taskId: s.created.task.id,
      expectedRevision: s.created.task.revision,
      maxSteps: 1,
    });
    await s.service.drain();
    const before = await s.state();
    // The first candidate is already delivered: the task is READY with no
    // reviewer waiting, while the internal index retains the version.
    expect(before.view.task.status).toBe('READY');
    expect(before.run?.reason).toBe('DELIVERED');
    expect(before.state.candidate).toBeNull();
    expect(before.candidatePortfolio?.candidates).toHaveLength(1);
    const input = await startInput(s);
    expect(DesktopCallSchema.safeParse({ method: 'startUserReasoning', args: input }).success).toBe(
      true,
    );
    await s.service.handle('desktop.startUserReasoning', input);
    await s.service.drain();
    let reasoning = await get(s);
    expect(reasoning.unit.state).toBe('RETURNED');
    expect(reasoning.unit.waitReason).toBeNull();
    expect(reasoning.stages).toHaveLength(2);
    expect(reasoning.unit.checks).toEqual([]);
    expect(reasoning.unit.candidate).not.toBeNull();
    const after = await s.state();
    expect(after.state.candidate).toEqual(before.state.candidate);
    expect(after.state.frontier).toEqual(before.state.frontier);
    expect(after.view.task.mode).toBe('research');
    expect(after.view.budget.limit).toBe(before.view.budget.limit);
    expect(after.view.budget.spent - before.view.budget.spent).toBe(20);
    expect(after.view.budget.reserved).toBe(0);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    expect(await s.client.list()).toHaveLength(1);
    expect(reasoning.unit.checks).toEqual([]);
    await expect(s.service.handle('desktop.checkUserReasoning', {})).rejects.toThrow();
    expect(reasoning.run?.state).toBe('STOPPED');
    reasoning = (await s.service.handle('desktop.handoffUserReasoning', {
      taskId: s.created.task.id,
      workUnitId: input.workUnitId,
      expectedRevision: reasoning.unit.revision,
      expectedEpoch: reasoning.unit.epoch,
      consumerTaskId: s.created.task.id,
      reason: 'Return the scoped conclusion to the ongoing research.',
    })) as UserReasoningView;
    expect(reasoning.handoffs).toHaveLength(1);
    await s.service.handle('desktop.adoptUserReasoning', {
      taskId: s.created.task.id,
      handoffId: reasoning.handoffs[0]!.id,
      expectedRevision: (await s.state()).view.task.revision,
      decision: 'INCLUDE',
      reason: 'Use only the conditional bound and retain assumption A.',
    });
    await s.service.drain();
    expect((await get(s)).adoptions.at(-1)?.decision).toBe('INCLUDE');
    expect((await s.state()).view.task.status).not.toBe('ACCEPTED');
    expect((await s.state()).state.candidate).toBeNull();
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });
  it('recovers a lost start acknowledgement and rejects an edited retry without creating another run or call', async () => {
    const s = await setup({
      fetch: async () =>
        response(proposal('candidate', 'Scoped result.', { reasoningReport: report })),
    });
    const request = s.client.request.bind(s.client);
    let lose = true;
    s.client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const result = await request<T>(kind, payload);
      if (kind === 'control.userReasoningStart' && lose) {
        lose = false;
        throw new Error('LOST_START_ACK');
      }
      return result;
    };
    const input = await startInput(s);
    await s.service.handle('desktop.startUserReasoning', input);
    await s.service.drain();
    const before = await s.state();
    await s.service.handle('desktop.startUserReasoning', input);
    await s.service.drain();
    expect((await s.state()).run).toEqual(before.run);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    const list = (await s.service.handle('desktop.listUserReasoning', {
      taskId: s.created.task.id,
    })) as UserReasoningList;
    expect(list.total).toBe(1);
    await expect(
      s.service.handle('desktop.startUserReasoning', {
        ...input,
        question: 'Different question under the old identity.',
      }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    await expect(
      s.service.handle('desktop.startUserReasoning', await startInput(s, 'another-unit')),
    ).rejects.toThrow('REASONING_START_REJECTED:REASONING_ACTIVE');
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });
  it('fails before creating authority when the native credential boundary is unavailable', async () => {
    const s = await setup({ native: false });
    const before = await s.state();
    await expect(
      s.service.handle('desktop.startUserReasoning', await startInput(s)),
    ).rejects.toThrow('REASONING_START_REJECTED:NATIVE_MODEL_BOUNDARY_REQUIRED');
    expect((await s.state()).run).toEqual(before.run);
    expect((await s.state()).view.operations).toEqual(before.view.operations);
    expect(
      (
        (await s.service.handle('desktop.listUserReasoning', {
          taskId: s.created.task.id,
        })) as UserReasoningList
      ).total,
    ).toBe(0);
    expect(s.fetch).not.toHaveBeenCalled();
  });
  it('cancels only the executing reasoning frame and an old start receipt cannot resurrect it', async () => {
    let entered!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted = false;
    const s = await setup({
      fetch: async (_url, init) => {
        entered();
        await new Promise<void>((resolve) => {
          if (init?.signal?.aborted) {
            aborted = true;
            resolve();
            return;
          }
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        throw new DOMException('Cancelled fixture request', 'AbortError');
      },
    });
    const input = await startInput(s);
    await s.service.handle('desktop.startUserReasoning', input);
    await dispatched;
    const current = await get(s);
    expect(current.activeOperations.some((operation) => operation.status === 'DISPATCHED')).toBe(
      true,
    );
    await s.service.handle('desktop.controlUserReasoning', {
      taskId: s.created.task.id,
      workUnitId: input.workUnitId,
      expectedRevision: current.unit.revision,
      expectedEpoch: current.unit.epoch,
      action: 'CANCEL',
    });
    await s.service.drain();
    expect(aborted).toBe(true);
    expect((await get(s)).unit.state).toBe('CANCELLED');
    const after = await s.state();
    expect(after.view.task.status).not.toBe('CANCELLED');
    expect(after.view.budget.spent + after.view.budget.reserved + after.view.budget.unknown).toBe(
      10,
    );
    expect(after.view.operations.some((operation) => operation.status === 'UNKNOWN')).toBe(true);
    await s.service.handle('desktop.startUserReasoning', input);
    await s.service.drain();
    expect((await get(s)).unit.state).toBe('CANCELLED');
    expect((await s.state()).run?.state).toBe('STOPPED');
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });
  it('answers a local missing premise without modifying the root input or granting another run', async () => {
    let count = 0;
    const prompts: string[] = [];
    const s = await setup({
      fetch: async (_url, init) => {
        prompts.push(String(init?.body));
        return response(
          ++count === 1
            ? proposal('needs_input', 'Supply the scope of assumption A.')
            : proposal('candidate', 'Result under the supplied finite-scope assumption.', {
                reasoningReport: report,
              }),
        );
      },
    });
    const before = await s.state();
    await s.service.handle('desktop.startUserReasoning', await startInput(s));
    await s.service.drain();
    let unit = await get(s);
    expect(unit.unit.state).toBe('WAITING');
    expect(unit.unit.waitReason).toBe('INPUT');
    const sourceRunId = unit.unit.sourceRunId;
    await s.service.handle('desktop.controlUserReasoning', {
      taskId: s.created.task.id,
      workUnitId: unit.unit.workUnitId,
      expectedRevision: unit.unit.revision,
      expectedEpoch: unit.unit.epoch,
      action: 'ANSWER',
      message: 'Assumption A applies only to the supplied finite domain.',
    });
    await s.service.drain();
    unit = await get(s);
    expect(unit.unit.sourceRunId).toBe(sourceRunId);
    expect(unit.unit.candidate).not.toBeNull();
    expect(unit.unit.userMessages?.[0]?.text).toBe(
      'Assumption A applies only to the supplied finite domain.',
    );
    expect(prompts[1]).toContain('Assumption A applies only to the supplied finite domain.');
    const after = await s.state();
    expect(after.view.task.inputVersion).toBe(before.view.task.inputVersion);
    expect(after.root).toEqual(before.root);
    expect(after.state.candidate).toBeNull();
    expect(after.run?.stepsAllocated).toBe(2);
    expect(s.fetch).toHaveBeenCalledTimes(2);
  });
  it('queues at the current root boundary and resumes that same authorization only after adoption', async () => {
    let entered!: () => void,
      release!: () => void,
      count = 0;
    const initialRequest = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const s = await setup({
      fetch: async () => {
        count++;
        if (count === 1) {
          entered();
          await gate;
          return response(proposal('progress', 'Main research waits for the intermediate bound.'));
        }
        if (count === 2)
          return response(
            proposal('candidate', 'The scoped bound is ready.', { reasoningReport: report }),
          );
        return response(
          proposal('candidate', 'The original research uses the checked conditional bound.'),
        );
      },
    });
    await s.service.handle('desktop.startUserTask', {
      taskId: s.created.task.id,
      expectedRevision: s.created.task.revision,
      maxSteps: 5,
    });
    await initialRequest;
    const source = await s.state();
    try {
      const input = await startInput(s);
      await s.service.handle('desktop.startUserReasoning', input);
    } finally {
      release();
    }
    await s.service.drain();
    let unit = await get(s);
    expect(unit.unit.state).toBe('RETURNED');
    expect(unit.run?.id).toBe(source.run?.id);
    expect(s.fetch).toHaveBeenCalledTimes(2);
    expect((await s.state()).state.candidate).toBeNull();
    await s.service.drain();
    expect(s.fetch).toHaveBeenCalledTimes(2);
    unit = (await s.service.handle('desktop.handoffUserReasoning', {
      taskId: s.created.task.id,
      workUnitId: unit.unit.workUnitId,
      expectedRevision: unit.unit.revision,
      expectedEpoch: unit.unit.epoch,
      consumerTaskId: s.created.task.id,
      reason: 'Return to the same active research run.',
    })) as UserReasoningView;
    await s.service.handle('desktop.adoptUserReasoning', {
      taskId: s.created.task.id,
      handoffId: unit.handoffs[0]!.id,
      expectedRevision: (await s.state()).view.task.revision,
      decision: 'INCLUDE',
      reason: 'Use the checked bound within its declared assumptions.',
    });
    await s.service.drain();
    const after = await s.state();
    expect(after.run?.id).toBe(source.run?.id);
    expect(after.run?.stepsAllocated).toBe(3);
    expect(after.view.budget.spent).toBe(30);
    // Resumed only after adoption, and then delivered like any other answer.
    expect(after.state.candidate).toBeNull();
    expect(after.view.task.status).toBe('READY');
    expect(after.run?.reason).toBe('DELIVERED');
    expect(after.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('unsupported participation in an ordinary native answer', () => {
  it('delivers the blue-card answer through the manually opened report function', async () => {
    const question = '上次更正后，账面还差多少张？请让两位助手独立核对，再用一句话告诉我结果。';
    const answer = '青色卡账面还差 12 张。',
      seats: string[] = [];
    const s = await setup({
      mode: 'general',
      nativeRoot: true,
      goal: '计划 60 张青色卡，更正后实领 48 张。' + question,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const text: string = body.input.at(-1).content;
        const packet = JSON.parse(
          text.startsWith('{') ? text : text.slice(text.lastIndexOf('\n\n') + 2),
        );
        if (packet.userMessage) return response(replayRouting('DIAGNOSE'));
        if (packet.seat) {
          seats.push(packet.seat);
          return response(replaySpeech(packet, '60 减 48 等于 12。'));
        }
        const handoff = packet.dialogueReports[0];
        expect(body.tools.map((t: { name: string }) => t.name)).toContain(
          NATIVE_REPORT_DELIVERY_FUNCTION,
        );
        expect(body.tools.map((t: { name: string }) => t.name)).not.toContain(dialogueFunction);
        const { workUnitId: _work, reportArtifactHash: _hash, ...use } = replayUse(handoff);
        const reportRef = body.instructions.match(/^HORAE_REPORT_RECEIPT_V1 (R-[0-9a-f]{12})$/m)[1];
        return response('', body.model, [
          functionItem('manual-blue-card', NATIVE_REPORT_DELIVERY_FUNCTION, {
            message: answer,
            dialogueUse: { ...use, reportRef },
          }),
        ]);
      },
    });
    await s.service.handle('desktop.startUserReasoning', {
      ...(await startInput(s)),
      question,
      maxCalls: 9,
      runPolicy: { maxSteps: 14 },
      execution: { kind: 'BILATERAL_DIALOGUE', maxDiscussionRounds: 1 },
    });
    await s.service.drain();
    const unit = await get(s),
      state = await s.state();
    expect(seats).toEqual(['A', 'B', 'A', 'B']);
    expect((await triggers(s)).total).toBe(0);
    expect(unit.deliveredAnswer?.messageId).toBe(state.messages.at(-1)?.id);
    expect(unit.unit.dialogue?.deliveredTurnId).toBe(state.messages.at(-1)?.turnId);
    expect(state.messages.filter((m) => m.role === 'assistant')).toMatchObject([
      { excerpt: answer },
    ]);
    expect(state.run?.reason).toBe('DELIVERED');
  });
  it.each([
    '我按计划和实领数核对，账面还差 12 张。',
    '经两位助手独立核对，结果一致，均确认还差 12 张。',
  ])(
    'streams and saves the exact ordinary answer without a correction request: %s',
    async (text) => {
      const s = await setup({
        nativeRoot: true,
        mode: 'general',
        goal: '核对后给我一句话。',
        fetch: async () => response(text),
      });
      await enableNativeDialogue(s);
      const preview = vi.spyOn(AssistantPreview.prototype, 'observe');
      try {
        await startRoot(s, 12);
        await s.service.drain();
        expect(
          preview.mock.calls
            .flatMap(([event]) => (event.type === 'text' ? [event.delta] : []))
            .join(''),
        ).toBe(text);
      } finally {
        preview.mockRestore();
      }
      const state = await s.state();
      expect(s.fetch).toHaveBeenCalledTimes(1);
      expect((await triggers(s)).total).toBe(0);
      expect(state.run?.reason).toBe('DELIVERED');
      expect(state.messages.filter((m) => m.role === 'assistant')).toMatchObject([
        { kind: 'answer', excerpt: text },
      ]);
      expect(state.view.budget).toMatchObject({ spent: 10, unknown: 0, reserved: 0 });
    },
  );
});
