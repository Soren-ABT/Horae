import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import type { AssistantPreviewPage } from '../packages/contracts/src/assistant-preview.js';
import type { ModelResourceCatalog } from '../packages/contracts/src/model-resources.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import {
  completion,
  replayHarness,
  replayModel,
  sse,
  sseHeaders,
} from './helpers/harness-replay.js';

test('Responses summary opt-in survives model binding, live corrections and reopening the task', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'horae-responses-summary-'));
  const first = '检查日期范围与重复项。'.repeat(500);
  const draft = '预计有两条重复记录。';
  const corrected = '核实后有一条重复记录。';
  const published = first + '\n\n' + corrected;
  const answer = '共 8 条记录，其中 7 条有效。';
  const privateMarker = 'PRIVATE_CONTINUATION_ONLY';
  const correction = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  const requests: { url: string; body: unknown }[] = [];
  let harness: Awaited<ReturnType<typeof replayHarness>> | undefined;
  try {
    harness = await replayHarness(dataDir, async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      const item = {
        type: 'reasoning',
        id: 'rs_offline',
        summary: [first, corrected].map((text) => ({ type: 'summary_text', text })),
        encrypted_content: privateMarker,
        content: [{ type: 'reasoning_text', text: privateMarker }],
        signature: privateMarker,
      };
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(stream) {
            const send = (frame: unknown) => stream.enqueue(encoder.encode(sse(frame)));
            send({ type: 'response.reasoning_text.delta', delta: privateMarker });
            send({
              type: 'response.reasoning_summary_text.delta',
              output_index: 0,
              summary_index: 0,
              delta: first,
            });
            send({
              type: 'response.reasoning_summary_text.delta',
              output_index: 0,
              summary_index: 1,
              delta: draft,
            });
            await correction.promise;
            send({
              type: 'response.reasoning_summary_text.done',
              output_index: 0,
              summary_index: 1,
              text: corrected,
            });
            send({
              type: 'response.reasoning_summary_part.done',
              output_index: 0,
              summary_index: 1,
              part: item.summary[1],
            });
            await complete.promise;
            send({ type: 'response.output_item.done', output_index: 0, item });
            send({ type: 'response.output_text.delta', delta: answer });
            send(
              completion([
                item,
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: answer }],
                },
              ]),
            );
            stream.close();
          },
        }),
        { headers: sseHeaders },
      );
    });
    const { control, client } = harness;
    const initial = await control.request<ModelResourceCatalog>('desktop.listModelResources');
    const model = initial.models.find((m) => m.model === replayModel)!;
    await control.request('desktop.saveModelEntry', {
      id: model.id,
      expectedRevision: model.revision,
      label: model.label,
      apiConnectionId: model.apiConnectionId,
      model: model.model,
      capabilities: model.capabilities,
      maxOutputTokens: 8192,
      parameters: { requestReasoningSummary: true },
    });
    const saved = await control.request<ModelResourceCatalog>('desktop.listModelResources');
    expect(saved.models.find((m) => m.id === model.id)?.parameters).toEqual({
      requestReasoningSummary: true,
    });
    const ref = await client.start({
      requestId: 'published-summary',
      prompt: '请核对记录的数量。',
    });
    const taskId = ref.sessionId;
    const preview = () =>
      control.request<AssistantPreviewPage | null>('desktop.readAssistantPreview', {
        taskId,
        runId: ref.runId,
        includeReasoningSummary: true,
      });
    const checkLive = async (reasoningSummary: string) => {
      const page = await vi.waitFor(
        async () => {
          const snapshot = await preview();
          expect(snapshot).toMatchObject({ text: '', reasoningSummary });
          return snapshot;
        },
        { timeout: 8000 },
      );
      expect(JSON.stringify(page)).not.toContain(privateMarker);
    };
    await checkLive(first + '\n\n' + draft);
    expect(requests).toEqual([
      {
        url: 'https://api.openai.com/v1/responses',
        body: expect.objectContaining({
          model: replayModel,
          stream: true,
          reasoning: { summary: 'auto' },
        }),
      },
    ]);
    correction.resolve();
    await checkLive(published);
    complete.resolve();
    const events = await Array.fromAsync(
      client.events(ref, { signal: AbortSignal.timeout(12000) }),
    );
    expect(events.at(-1)).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
    expect(JSON.stringify(events)).not.toContain(privateMarker);
    expect((await client.result(ref)).lastMessage?.text).toBe(answer);
    const checkHistory = (task: UserTaskView) => {
      const reply = task.messages.find((m) => m.role === 'assistant' && m.kind === 'answer');
      expect(reply).toMatchObject({ excerpt: answer, reasoningSummary: published });
      expect(reply).not.toHaveProperty('reasoningSummaryTruncated');
      expect(JSON.stringify(task.messages)).not.toContain(privateMarker);
    };
    checkHistory(await control.request<UserTaskView>('desktop.userTask', { taskId }));
    await harness.close();
    harness = undefined;
    const reopened = await KernelClient.open(dataDir);
    try {
      checkHistory(await reopened.request<UserTaskView>('control.userTask', { taskId }));
    } finally {
      await reopened.close();
    }
  } finally {
    correction.resolve();
    complete.resolve();
    await harness?.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 35000);
