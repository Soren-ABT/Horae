import {
  classifyProviderError,
  type ProviderEvent,
  type ProviderKind,
  type StopReason,
  type Usage,
} from './types.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function usageFor(provider: ProviderKind, value: unknown, previous: Usage | null): Usage {
  const raw = object(value);
  const merge = (next: number | null, old: number | null | undefined) => next ?? old ?? null;
  if (provider === 'openai')
    return {
      inputTokens: count(raw.input_tokens),
      outputTokens: count(raw.output_tokens),
      totalTokens: count(raw.total_tokens),
      cachedInputTokens: count(object(raw.input_tokens_details).cached_tokens),
      reasoningTokens: count(object(raw.output_tokens_details).reasoning_tokens),
      raw: value,
    };
  if (provider === 'anthropic')
    return {
      inputTokens: merge(count(raw.input_tokens), previous?.inputTokens),
      outputTokens: merge(count(raw.output_tokens), previous?.outputTokens),
      totalTokens: count(raw.total_tokens),
      cachedInputTokens: merge(count(raw.cache_read_input_tokens), previous?.cachedInputTokens),
      reasoningTokens: count(raw.reasoning_tokens),
      raw: value,
    };
  return {
    inputTokens: count(raw.promptTokenCount),
    outputTokens: count(raw.candidatesTokenCount),
    totalTokens: count(raw.totalTokenCount),
    cachedInputTokens: count(raw.cachedContentTokenCount),
    reasoningTokens: count(raw.thoughtsTokenCount),
    raw: value,
  };
}

function stopReason(provider: ProviderKind, reason: string | null): StopReason {
  if (reason === null) return 'missing_terminal';
  if (provider === 'anthropic') {
    if (reason === 'end_turn' || reason === 'stop_sequence') return 'complete';
    if (reason === 'tool_use') return 'tool_calls';
    if (reason === 'pause_turn') return 'continuation';
    if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'truncated';
    if (reason === 'refusal') return 'refusal';
    // pause_turn is a continuation boundary, never completed work.
    return 'missing_terminal';
  }
  if (reason === 'STOP') return 'complete';
  if (reason === 'CONTINUATION') return 'continuation';
  if (reason === 'MAX_TOKENS') return 'truncated';
  if (
    ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(
      reason,
    )
  )
    return 'refusal';
  return 'error';
}

interface ToolState {
  id: string;
  name: string | null;
  arguments: string;
  native: unknown;
}

/** Native envelopes remain available; normalized fields are a projection, not a conversation format. */
export async function* normalizeStream(
  provider: ProviderKind,
  source: AsyncIterable<unknown>,
  signal?: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  let usage: Usage | null = null;
  let reason: StopReason = 'missing_terminal';
  let nativeReason: string | null = null;
  let terminal = false;
  let refused = false;
  let hasTools = false;
  let streamError = false;
  const tools = new Map<string, ToolState>();
  try {
    for await (const raw of source) {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      const event = object(raw);
      // Retain errors too: replay/attribution must see the original protocol envelope.
      yield { type: 'native', provider, raw };
      if (event.type === 'error') {
        const native = object(event.error);
        const nativeType = text(native.type) ?? text(event.code);
        const status =
          nativeType === 'rate_limit_error' ? 429 : nativeType === 'overloaded_error' ? 503 : 500;
        yield { type: 'error', error: classifyProviderError({ status }) };
        reason = 'error';
        nativeReason = nativeType;
        terminal = true;
        streamError = true;
        continue;
      }
      if (provider === 'openai') {
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string')
          yield { type: 'text', delta: event.delta };
        if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done')
          refused = true;
        if (
          event.type === 'response.output_item.added' ||
          event.type === 'response.output_item.done'
        ) {
          const item = object(event.item);
          if (item.type === 'function_call') {
            const key = text(item.id) ?? String(event.output_index);
            const existing = tools.get(key);
            const tool = {
              id: text(item.call_id) ?? text(item.id) ?? key,
              name: text(item.name),
              arguments: text(item.arguments) ?? existing?.arguments ?? '',
              native: event.item,
            };
            tools.set(key, tool);
            hasTools = true;
            yield { type: 'tool', ...tool, complete: event.type === 'response.output_item.done' };
          }
        }
        if (
          event.type === 'response.function_call_arguments.delta' ||
          event.type === 'response.function_call_arguments.done'
        ) {
          const key = text(event.item_id) ?? String(event.output_index);
          const tool = tools.get(key);
          if (!tool)
            throw Object.assign(new Error('Tool delta has no matching item'), {
              name: 'ProviderProtocolError',
            });
          tool.arguments = event.type.endsWith('.done')
            ? (text(event.arguments) ?? tool.arguments)
            : tool.arguments + (text(event.delta) ?? '');
          yield { type: 'tool', ...tool, complete: event.type.endsWith('.done'), native: raw };
        }
        if (
          ['response.completed', 'response.incomplete', 'response.failed'].includes(
            String(event.type),
          )
        ) {
          const response = object(event.response);
          if (response.usage !== undefined && response.usage !== null) {
            usage = usageFor(provider, response.usage, usage);
            yield { type: 'usage', usage };
          }
          for (const item of array(response.output)) {
            const output = object(item);
            if (output.type === 'function_call') hasTools = true;
            if (array(output.content).some((part) => object(part).type === 'refusal'))
              refused = true;
          }
          terminal = true;
          nativeReason =
            text(object(response.incomplete_details).reason) ??
            text(response.status) ??
            String(event.type);
          if (event.type === 'response.failed') reason = 'error';
          else if (event.type === 'response.incomplete')
            reason =
              nativeReason === 'content_filter'
                ? 'refusal'
                : nativeReason === 'max_output_tokens'
                  ? 'truncated'
                  : 'missing_terminal';
          else reason = refused ? 'refusal' : hasTools ? 'tool_calls' : 'complete';
        }
      } else if (provider === 'anthropic') {
        if (event.type === 'message_start') {
          const start = object(event.message);
          if (start.usage !== undefined) {
            usage = usageFor(provider, start.usage, usage);
            yield { type: 'usage', usage };
          }
        }
        if (event.type === 'content_block_start') {
          const block = object(event.content_block);
          if (block.type === 'text' && typeof block.text === 'string' && block.text)
            yield { type: 'text', delta: block.text };
          if (block.type === 'tool_use') {
            const key = String(event.index);
            const input = object(block.input);
            const tool = {
              id: text(block.id) ?? key,
              name: text(block.name),
              arguments: Object.keys(input).length > 0 ? JSON.stringify(input) : '',
              native: event.content_block,
            };
            tools.set(key, tool);
            hasTools = true;
            yield { type: 'tool', ...tool, complete: false };
          }
        }
        if (event.type === 'content_block_delta') {
          const delta = object(event.delta);
          if (delta.type === 'text_delta' && typeof delta.text === 'string')
            yield { type: 'text', delta: delta.text };
          if (delta.type === 'input_json_delta') {
            const tool = tools.get(String(event.index));
            if (!tool)
              throw Object.assign(new Error('Tool delta has no matching block'), {
                name: 'ProviderProtocolError',
              });
            tool.arguments += text(delta.partial_json) ?? '';
            yield { type: 'tool', ...tool, complete: false, native: raw };
          }
        }
        if (event.type === 'content_block_stop') {
          const tool = tools.get(String(event.index));
          if (tool)
            yield {
              type: 'tool',
              ...tool,
              arguments: tool.arguments || '{}',
              complete: true,
              native: raw,
            };
        }
        if (event.type === 'message_delta') {
          nativeReason = text(object(event.delta).stop_reason) ?? nativeReason;
          if (event.usage !== undefined) {
            usage = usageFor(provider, event.usage, usage);
            yield { type: 'usage', usage };
          }
        }
        if (event.type === 'message_stop') {
          terminal = true;
          reason = stopReason(provider, nativeReason);
        }
      } else {
        if (event.usageMetadata !== undefined) {
          usage = usageFor(provider, event.usageMetadata, usage);
          yield { type: 'usage', usage };
        }
        const feedback = object(event.promptFeedback);
        if (feedback.blockReason && feedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
          terminal = true;
          reason = 'refusal';
          nativeReason = String(feedback.blockReason);
        }
        for (const candidateValue of array(event.candidates)) {
          const candidate = object(candidateValue);
          // Request construction fixes candidateCount=1. Extra candidates indicate incompatible transport.
          if (candidate.index !== undefined && candidate.index !== 0)
            throw Object.assign(new Error('Unexpected extra candidate'), {
              name: 'ProviderProtocolError',
            });
          for (const partValue of array(object(candidate.content).parts)) {
            const part = object(partValue);
            if (typeof part.text === 'string' && part.thought !== true)
              yield { type: 'text', delta: part.text };
            if (part.functionCall) {
              const call = object(part.functionCall);
              if (call.partialArgs !== undefined || call.willContinue === true)
                throw Object.assign(
                  new Error('Partial function-call protocol requires a separate profile'),
                  { name: 'ProviderProtocolError' },
                );
              hasTools = true;
              const id = text(call.id) ?? `candidate-0-call-${tools.size}`;
              const tool = {
                id,
                name: text(call.name),
                arguments: JSON.stringify(call.args ?? {}),
                native: partValue,
              };
              tools.set(id, tool);
              yield { type: 'tool', ...tool, complete: true };
            }
          }
          if (typeof candidate.finishReason === 'string') {
            terminal = true;
            nativeReason = candidate.finishReason;
            reason = stopReason(provider, nativeReason);
            if (reason === 'complete' && hasTools) reason = 'tool_calls';
          }
        }
      }
    }
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  } catch (error) {
    const classified = classifyProviderError(error, signal?.aborted);
    yield { type: 'error', error: classified };
    reason = classified.code === 'CANCELLED' ? 'cancelled' : 'error';
    nativeReason = null;
    terminal = true;
  }
  yield {
    type: 'finish',
    reason:
      streamError && reason !== 'cancelled' ? 'error' : terminal ? reason : 'missing_terminal',
    nativeReason,
    usage,
  };
}
