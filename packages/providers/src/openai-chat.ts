import type OpenAI from 'openai';
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions/completions.js';
import type { NativeTransport } from './types.js';

type Fields = Record<string, unknown>;
function chatMessages(body: Fields): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [];
  if (typeof body.instructions === 'string' && body.instructions)
    messages.push({ role: 'system', content: body.instructions });
  const input =
    typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input)) throw new Error('Invalid Chat Completions messages');
  for (const item of input) {
    if (item.type === 'function_call') {
      let previous = messages.at(-1);
      if (previous?.role !== 'assistant') {
        previous = { role: 'assistant', content: null };
        messages.push(previous);
      }
      (previous.tool_calls ??= []).push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
    } else if (item.role === 'assistant') {
      const content =
        typeof item.content === 'string'
          ? item.content
          : (item.content ?? []).map((part: Fields) => part.text ?? part.refusal ?? '').join('');
      messages.push({
        role: 'assistant',
        content,
        ...(item.reasoning_content && { reasoning_content: item.reasoning_content }),
      });
    } else if (item.role === 'user') {
      const content =
        typeof item.content === 'string'
          ? item.content
          : item.content.map((part: Fields) => {
              if (part.type === 'input_text') return { type: 'text', text: part.text };
              if (part.type === 'input_image')
                return {
                  type: 'image_url',
                  image_url: { url: part.image_url, detail: part.detail },
                };
              throw new Error('Unsupported Chat Completions content');
            });
      messages.push({ role: 'user', content });
    } else throw new Error('Unsupported Chat Completions message');
  }
  return messages;
}

function chatBody(body: Fields, official: boolean): ChatCompletionCreateParamsStreaming {
  const tools = body.tools as Fields[] | undefined;
  const effort = (body.reasoning as Fields | undefined)?.effort;
  return {
    model: String(body.model),
    messages: chatMessages(body),
    stream: true,
    stream_options: { include_usage: true },
    ...(official
      ? { max_completion_tokens: Number(body.max_output_tokens) }
      : { max_tokens: Number(body.max_output_tokens) }),
    ...(typeof body.temperature === 'number' && { temperature: body.temperature }),
    ...(typeof body.top_p === 'number' && { top_p: body.top_p }),
    ...(typeof effort === 'string' && {
      reasoning_effort: effort as NonNullable<
        ChatCompletionCreateParamsStreaming['reasoning_effort']
      >,
    }),
    ...(tools?.length && {
      tools: tools.map((def) => {
        if (typeof def.name !== 'string') throw new Error('Invalid function name');
        return {
          type: 'function' as const,
          function: {
            name: def.name,
            ...(typeof def.description === 'string' && { description: def.description }),
            ...(def.parameters !== null &&
              typeof def.parameters === 'object' && { parameters: def.parameters as Fields }),
            ...(typeof def.strict === 'boolean' && { strict: def.strict }),
          },
        };
      }),
    }),
  };
}

async function* chatFrames(source: AsyncIterable<ChatCompletionChunk>) {
  let model: string | undefined,
    tier: ChatCompletionChunk['service_tier'],
    usage: ChatCompletionChunk['usage'];
  let finish: string | undefined,
    text = '',
    thinking = '',
    refusal = '';
  const calls = new Map<
    number,
    { type: 'function_call'; id: string; call_id: string; name: string; arguments: string }
  >();
  const announced = new Set<number>();
  let invalidToolStream = false;
  for await (const chunk of source) {
    if (chunk.model && model && chunk.model !== model)
      throw new Error('Chat response changed model');
    if (chunk.model) model = chunk.model;
    if (chunk.service_tier) tier = chunk.service_tier;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices.find((v) => v.index === 0);
    if (!choice) continue; // Usage can arrive in its own final chunk.
    const delta = choice.delta;
    if (
      finish &&
      (delta.content ||
        delta.refusal ||
        delta.tool_calls?.length ||
        (choice.finish_reason && choice.finish_reason !== finish))
    )
      invalidToolStream = true;
    if (delta.content) {
      text += delta.content;
      yield { type: 'response.output_text.delta', delta: delta.content };
    }
    if (delta.refusal) {
      refusal += delta.refusal;
      yield { type: 'response.refusal.delta', delta: delta.refusal };
    }
    if ('reasoning_content' in delta && typeof delta.reasoning_content === 'string')
      thinking += delta.reasoning_content;
    if ('reasoning_summary' in delta && typeof delta.reasoning_summary === 'string')
      yield { type: 'response.reasoning_summary_text.delta', delta: delta.reasoning_summary };
    for (const entry of delta.tool_calls ?? []) {
      const call = calls.get(entry.index) ?? {
        type: 'function_call' as const,
        id: '',
        call_id: '',
        name: '',
        arguments: '',
      };
      if (
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0 ||
        (entry.id && call.id && entry.id !== call.id)
      )
        invalidToolStream = true;
      if (entry.id) call.id = call.call_id = entry.id;
      call.name += entry.function?.name ?? '';
      call.arguments += entry.function?.arguments ?? '';
      calls.set(entry.index, call);
      // The live UI can show preparation as soon as the call is identifiable.
      // Execution still consumes the complete arguments from the terminal response.
      // Some compatible servers send a function name in pieces before its
      // arguments. Avoid announcing a different function from the final one.
      if (call.id && call.name && call.arguments && !announced.has(entry.index)) {
        announced.add(entry.index);
        yield { type: 'response.output_item.added', item: { ...call, arguments: '' } };
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  if (!finish) return; // A dropped stream must never count as a completed reply.
  const output: Fields[] = [];
  if (text || thinking || refusal)
    output.push({
      type: 'message',
      role: 'assistant',
      content: refusal ? [{ type: 'refusal', refusal }] : [{ type: 'output_text', text }],
      ...(thinking && { reasoning_content: thinking }),
    });
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    if (!call.id || !call.name) invalidToolStream = true;
    output.push(finish === 'length' ? { ...call, status: 'incomplete' } : call);
    if (finish === 'tool_calls' && !invalidToolStream)
      yield { type: 'response.output_item.done', item: call };
  }
  const status =
    finish === 'stop' || finish === 'tool_calls'
      ? 'completed'
      : finish === 'length' || finish === 'content_filter'
        ? 'incomplete'
        : 'failed';
  yield {
    type: 'response.' + status,
    response: {
      status,
      // A plain stop cannot release a call, even if the arguments look complete.
      // A clean, contradictory finish can request one *new* proposal instead.
      ...(finish === 'stop' &&
        !refusal &&
        !invalidToolStream &&
        calls.size > 0 && {
          chatToolFinishMismatch: true,
        }),
      ...(finish === 'tool_calls' &&
        !refusal &&
        !invalidToolStream &&
        !calls.size && {
          chatToolCallMissing: true,
        }),
      ...(invalidToolStream ||
      (finish === 'stop' && calls.size > 0) ||
      (finish === 'tool_calls' && !calls.size)
        ? { chatToolProtocolError: true }
        : {}),
      model,
      service_tier: tier,
      output,
      ...(status === 'incomplete' && {
        incomplete_details: {
          reason: finish === 'length' ? 'max_output_tokens' : 'content_filter',
        },
      }),
      ...(usage && {
        usage: {
          input_tokens: usage.prompt_tokens,
          output_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
          input_tokens_details:
            usage.prompt_tokens_details?.cached_tokens == null &&
            'prompt_cache_hit_tokens' in usage &&
            typeof usage.prompt_cache_hit_tokens === 'number'
              ? { ...usage.prompt_tokens_details, cached_tokens: usage.prompt_cache_hit_tokens }
              : usage.prompt_tokens_details,
          output_tokens_details: usage.completion_tokens_details,
        },
      }),
    },
  };
}

export function chatTransport(client: OpenAI, official: boolean): NativeTransport {
  return async (body, signal) =>
    chatFrames(
      await client.chat.completions.create(chatBody(body, official), {
        maxRetries: 0,
        ...(signal && { signal }),
      }),
    );
}
