import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hasDuplicateJsonKeys } from '../packages/contracts/src/json-member-keys.js';
import {
  completedNativeItems,
  NativeCompletionError,
} from '../packages/providers/src/native-conversation.js';
import { collectModelEvidence, MODEL_STREAM_LIMITS } from '../packages/providers/src/evidence.js';
import { StreamSpool } from '../packages/storage/src/stream-spool.js';
import type { ProviderKind } from '../packages/providers/src/types.js';
import { chatTransport } from '../packages/providers/src/openai-chat.js';
import { absentChatCall } from '../packages/kernel/src/native-write-interruption.js';

function recorded(provider: ProviderKind, ...frames: unknown[]) {
  return frames.map((raw) => ({ type: 'native' as const, provider, raw }));
}

it('attests a missing call only for a clean Chat tool finish with no action or refusal', async () => {
  const entry = {
    index: 0,
    id: 'edit-1',
    type: 'function',
    function: { name: 'workspace_edit', arguments: '{}' },
  };
  for (const [delta, finish_reason, absent] of [
    [{}, 'tool_calls', true],
    [{ content: 'No action requested' }, 'stop', false],
    [{ refusal: 'Declined' }, 'tool_calls', false],
    [{ tool_calls: [entry] }, 'stop', false],
    [{ tool_calls: [entry] }, 'tool_calls', false],
    [{ tool_calls: [{ ...entry, id: '' }] }, 'tool_calls', false],
    [
      { tool_calls: [{ ...entry, function: { name: 'workspace_edit', arguments: '{' } }] },
      'length',
      false,
    ],
  ] as const) {
    async function* create() {
      yield { model: 'test', choices: [{ index: 0, delta, finish_reason }] };
    }
    const transport = chatTransport(
      { chat: { completions: { create } } } as unknown as Parameters<typeof chatTransport>[0],
      false,
    );
    const frames: unknown[] = [];
    for await (const frame of await transport({
      input: 'test',
      model: 'test',
      max_output_tokens: 30,
    }))
      frames.push(frame);
    // Replay the persisted Wire JSON. Transport objects still have optional
    // undefined fields (for example service_tier) that never enter the spool.
    const events = recorded('openai', ...JSON.parse(JSON.stringify(frames)));
    expect(absentChatCall(events)).toBe(absent);
    if (absent) {
      expect(await collectModelEvidence('openai', events)).toMatchObject({
        terminal: true,
        reason: 'tool_calls',
      });
      expect(() => completedNativeItems('openai', events)).toThrow(NativeCompletionError);
    }
  }
});
const call = {
  type: 'function_call',
  id: 'item',
  call_id: 'call',
  name: 'workspace_read',
  arguments: '{}',
};
const start = { type: 'response.output_item.added', item: call };
const complete = <T extends unknown[]>(...output: T) => ({
  type: 'response.completed',
  response: { status: 'completed', output },
});
const anthStart = { type: 'message_start', message: { content: [], usage: { input_tokens: 670 } } };
const anthTool = {
  type: 'content_block_start',
  index: 0,
  content_block: { type: 'tool_use', name: 'workspace_edit', id: 'edit', input: {} },
};
const args = (partial_json: string) => ({
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'input_json_delta', partial_json },
});
const close = { type: 'content_block_stop', index: 0 };
const stop = (stop_reason: string) => ({
  type: 'message_delta',
  delta: { stop_reason },
  usage: { output_tokens: 31 },
});
const end = { type: 'message_stop' };

it('does not feed unsupported JSON numbers or depth to the model-result transaction', () => {
  for (const raw of [
    '{"amount":1e999}',
    '{"value":' + '['.repeat(70) + '0' + ']'.repeat(70) + '}',
  ]) {
    expect(() =>
      completedNativeItems('openai', recorded('openai', complete({ ...call, arguments: raw }))),
    ).toThrow(NativeCompletionError);
    expect(() =>
      completedNativeItems('anthropic', recorded('anthropic', anthTool, args(raw), close)),
    ).toThrow(NativeCompletionError);
  }
});

it('rejects a message and function sharing a response item id in either order', () => {
  const message = { type: 'message', id: call.id, content: [] };
  for (const output of [
    [message, call],
    [call, message],
  ])
    expect(() => completedNativeItems('openai', recorded('openai', complete(...output)))).toThrow(
      NativeCompletionError,
    );
});

it('maps DeepSeek cache hits without replacing nested usage or assuming missing counts are zero', async () => {
  for (const [extra, expected] of [
    [{ prompt_cache_hit_tokens: 34 }, 34],
    [{ prompt_cache_hit_tokens: 34, prompt_tokens_details: { cached_tokens: 30 } }, 30],
    [{}, undefined],
  ] as const) {
    async function* create() {
      yield {
        model: 'test',
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
      };
      yield {
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, ...extra },
      };
    }
    const transport = chatTransport(
      { chat: { completions: { create } } } as unknown as Parameters<typeof chatTransport>[0],
      false,
    );
    const frames: unknown[] = [];
    const stream = await transport({ input: 'test', model: 'test', max_output_tokens: 30 });
    for await (const frame of stream) frames.push(frame);
    const last = frames.at(-1) as {
      response: { usage: { input_tokens_details?: { cached_tokens?: number } } };
    };
    expect(last.response.usage.input_tokens_details?.cached_tokens).toBe(expected);
  }
});

it('rejects conflicting fallback arguments without a final call item', () => {
  const done = {
    type: 'response.function_call_arguments.done',
    item_id: 'item',
    arguments: '{"path":"a"}',
  };
  const other = { ...done, arguments: '{"path":"b"}' };
  expect(() =>
    completedNativeItems('openai', recorded('openai', start, done, other, complete())),
  ).toThrow(NativeCompletionError);
  expect(
    completedNativeItems('openai', recorded('openai', start, done, done, complete())).calls[0]
      ?.arguments,
  ).toEqual({ path: 'a' });
});

it('distinguishes an exhausted context from an exhausted output on the sealed provider stream', async () => {
  for (const reason of ['model_context_window_exceeded', 'max_tokens']) {
    const result = await collectModelEvidence(
      'anthropic',
      recorded('anthropic', anthStart, stop(reason), end),
      undefined,
      true,
    );
    expect(result).toMatchObject({
      terminal: true,
      reason: 'truncated',
      candidateJson: null,
      nativeUsage: { input_tokens: 670, output_tokens: 31 },
    });
    expect(!!result.contextWindowExceeded).toBe(reason === 'model_context_window_exceeded');
  }
});
it('never promotes an end_turn to an executable tool batch or loses settled usage', async () => {
  const frames = [anthStart, anthTool, args('{}'), close, stop('end_turn'), end];
  const result = await collectModelEvidence(
    'anthropic',
    recorded('anthropic', ...frames),
    'native-client-tools-v1',
    true,
  );
  expect(result).toMatchObject({
    toolProtocolError: true,
    hasErrors: true,
    terminal: true,
    nativeUsage: { output_tokens: 31 },
  });
});
it('keeps a provider refusal final even if a later delta tries to change the stop reason', async () => {
  const frames = [anthStart, anthTool, args('{}'), close, stop('refusal'), stop('tool_use'), end];
  const result = await collectModelEvidence(
    'anthropic',
    recorded('anthropic', ...frames),
    'native-client-tools-v1',
    true,
  );
  expect(result.hasErrors).toBe(true);
  expect(result.reason).not.toBe('tool_calls');
});
it('rejects an Anthropic input replacing an already populated initial block', () => {
  const started = {
    ...anthTool,
    content_block: { ...anthTool.content_block, input: { path: 'a' } },
  };
  expect(() =>
    completedNativeItems('anthropic', recorded('anthropic', started, args('{"path":"b"}'), close)),
  ).toThrow(NativeCompletionError);
  expect(
    completedNativeItems('anthropic', recorded('anthropic', started, close)).calls[0]?.arguments,
  ).toEqual({ path: 'a' });
});
it('rejects duplicate escaped nested keys across native tools while allowing two independent edits', () => {
  const repeated = '{"edits":[{"path":"a","p\\u0061th":"b"}]}';
  expect(hasDuplicateJsonKeys(repeated)).toBe(true);
  expect(() =>
    completedNativeItems('openai', recorded('openai', complete({ ...call, arguments: repeated }))),
  ).toThrow(NativeCompletionError);
  expect(() =>
    completedNativeItems(
      'anthropic',
      recorded('anthropic', anthTool, args(repeated.slice(0, 22)), args(repeated.slice(22)), close),
    ),
  ).toThrow(NativeCompletionError);
  const normal = JSON.stringify({
    edits: [{ path: 'a', content: '\\"{}:'.repeat(22000) }, { path: 'b' }],
  });
  expect(hasDuplicateJsonKeys(normal)).toBe(false);
  expect(
    completedNativeItems('openai', recorded('openai', complete({ ...call, arguments: normal })))
      .calls[0]?.arguments,
  ).toEqual(JSON.parse(normal));
});
it('does not accept a different function or call id under the same response item id', () => {
  for (const item of [
    { ...call, name: 'workspace_edit' },
    { ...call, call_id: 'second' },
  ]) {
    expect(() => completedNativeItems('openai', recorded('openai', start, complete(item)))).toThrow(
      NativeCompletionError,
    );
    expect(() => completedNativeItems('openai', recorded('openai', complete(call, item)))).toThrow(
      NativeCompletionError,
    );
  }
});
it('prevents a late addition from reviving an already closed response item', () => {
  const done = { type: 'response.output_item.done', item: call };
  const final = {
    type: 'response.function_call_arguments.done',
    item_id: 'item',
    arguments: '{"path":"b"}',
  };
  expect(() =>
    completedNativeItems('openai', recorded('openai', start, done, start, final, complete())),
  ).toThrow(NativeCompletionError);
});
it('persists and replays a large terminal snapshot with the same answer and usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-provider-size-'));
  const id = 'chat-long-answer';
  const writer = StreamSpool.create(dir, id, { limits: MODEL_STREAM_LIMITS });
  try {
    const text = '卷积结构\n'.repeat(25000);
    const terminal = complete({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    });
    const raw = {
      ...terminal,
      response: { ...terminal.response, usage: { input_tokens: 888, output_tokens: 110000 } },
    };
    for (let i = 0; i < text.length; i += 4000)
      writer.append(
        {
          type: 'native',
          provider: 'openai',
          raw: { type: 'response.output_text.delta', delta: text.slice(i, i + 4000) },
        },
        { buffered: true },
      );
    writer.append({ type: 'native', provider: 'openai', raw });
    const manifest = writer.seal({ state: 'completed' });
    const result = await collectModelEvidence(
      'openai',
      StreamSpool.inspect(dir, id, { maxEvents: 100 }).events.map((e) => e.event),
      undefined,
      true,
    );
    expect(manifest.state).toBe('completed');
    expect(result.terminal).toBe(true);
    expect(result.candidateText === text).toBe(true);
    expect(result.nativeUsage).toEqual(raw.response.usage);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
