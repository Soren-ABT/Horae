import { expect, it } from 'vitest';
import { normalizeStream } from '../packages/providers/src/normalize.js';
import { reportedUsage } from '../packages/providers/src/reported-usage.js';
import { completedNativeItems } from '../packages/providers/src/native-conversation.js';
import { collectModelEvidence } from '../packages/providers/src/evidence.js';
import type { ProviderEvent } from '../packages/providers/src/types.js';

it('exposes provider totals without counting thought and cache subsets twice', () => {
  expect(
    reportedUsage('anthropic', {
      input_tokens: 21832,
      cache_read_input_tokens: 8064,
      output_tokens: 8192,
      output_tokens_details: { thinking_tokens: 5462 },
    }),
  ).toEqual({ input: 29896, cachedInput: 8064, output: 8192, reasoning: 5462 });
  expect(
    reportedUsage('anthropic', {
      input_tokens: 40,
      cache_read_input_tokens: 24,
      cache_creation_input_tokens: 10,
      output_tokens: 11,
      output_tokens_details: { thinking_tokens: 12 },
    }),
  ).toEqual({ input: 74, cachedInput: 24, output: 11 });
  expect(
    reportedUsage('openai', {
      input_tokens: 128,
      output_tokens: 32,
      input_tokens_details: { cached_tokens: 64 },
      output_tokens_details: { reasoning_tokens: 8 },
    }),
  ).toEqual({ input: 128, cachedInput: 64, output: 32, reasoning: 8 });
  expect(
    reportedUsage('google', {
      promptTokenCount: 100,
      candidatesTokenCount: 4,
      cachedContentTokenCount: 8,
      thoughtsTokenCount: 6,
    }),
  ).toEqual({ input: 100, cachedInput: 8, output: 10, reasoning: 6 });
  for (const cached_tokens of [undefined, 50, -1, 1.5]) {
    expect(
      reportedUsage('openai', {
        input_tokens: 42,
        output_tokens: 6,
        input_tokens_details: { cached_tokens },
      }),
    ).toEqual({ input: 42, output: 6 });
  }
  for (const bad of [
    undefined,
    null,
    {},
    { input_tokens: -1, output_tokens: 1 },
    { input_tokens: 1.5, output_tokens: 2 },
    { input_tokens: 2, output_tokens: Number.MAX_SAFE_INTEGER },
  ])
    expect(reportedUsage('anthropic', bad)).toBeUndefined();
});

it('preserves every native argument fragment without recording every prefix of a long write', async () => {
  const text = JSON.stringify({
    edits: [{ op: 'create', path: 'draft.tex', content: '卷积网络\n'.repeat(3300) }],
  });
  async function* source() {
    yield { type: 'message_start', message: { content: [], usage: { input_tokens: 131 } } };
    yield {
      type: 'content_block_start',
      index: 0,
      content_block: { id: 'call-1', name: 'workspace_edit', type: 'tool_use', input: {} },
    };
    for (let i = 0; i < text.length; i += 6)
      yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: text.slice(i, i + 6) },
      };
    yield { type: 'content_block_stop', index: 0 };
    yield {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 14700 },
    };
    yield { type: 'message_stop' };
  }
  const events: ProviderEvent[] = [];
  for await (const event of normalizeStream('anthropic', source())) events.push(event);
  const markers = events.filter((e) => e.type === 'tool');
  expect(markers.map((x) => x.complete)).toEqual([false, true]);
  expect(markers[1]?.arguments).toBe(text);
  expect(Buffer.byteLength(JSON.stringify(events))).toBeLessThan(1024 * 1024);
  const receipt = await collectModelEvidence('anthropic', events, 'native-client-tools-v1', true);
  expect(receipt).toMatchObject({
    terminal: true,
    reason: 'tool_calls',
    hasErrors: false,
    candidateText: '',
  });
  expect(completedNativeItems('anthropic', events).calls).toEqual([
    { name: 'workspace_edit', id: 'call-1', providerId: 'call-1', arguments: JSON.parse(text) },
  ]);
});
