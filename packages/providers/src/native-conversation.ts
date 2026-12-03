import { canonicalJson } from '../../contracts/src/index.js';
import type { ProviderKind, ProviderRequest } from './types.js';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export interface NativeToolCall {
  id: string;
  providerId: string | null;
  name: string;
  arguments: unknown;
}
export interface NativeCompletion {
  version: 1;
  provider: ProviderKind;
  items: unknown[];
  calls: NativeToolCall[];
}

/** Only call after collectModelEvidence established a complete, valid native terminal. */
export function completedNativeItems(
  provider: ProviderKind,
  events: Iterable<unknown>,
): NativeCompletion {
  let items: unknown[] = [];
  const openai = new Map<string, unknown>();
  const anthropic = new Map<number, { block: Obj; json: string }>();
  for (const envelope of events) {
    const e = object(envelope);
    if (e.type !== 'native' || e.provider !== provider) continue;
    const raw = object(e.raw);
    if (provider === 'openai') {
      if (raw.type === 'response.output_item.done') {
        const item = object(raw.item);
        openai.set(String(item.id ?? raw.output_index), item);
      }
      if (raw.type === 'response.completed') items = array(object(raw.response).output);
    } else if (provider === 'anthropic') {
      if (raw.type === 'message_start')
        array(object(raw.message).content).forEach((block, index) =>
          anthropic.set(index, { block: structuredClone(object(block)), json: '' }),
        );
      if (raw.type === 'content_block_start')
        anthropic.set(Number(raw.index), {
          block: structuredClone(object(raw.content_block)),
          json: '',
        });
      if (raw.type === 'content_block_delta') {
        const state = anthropic.get(Number(raw.index));
        if (!state) throw new Error('NATIVE_BLOCK_PAIR_MISSING');
        const delta = object(raw.delta);
        if (delta.type === 'text_delta')
          state.block.text = String(state.block.text ?? '') + String(delta.text ?? '');
        else if (delta.type === 'thinking_delta')
          state.block.thinking = String(state.block.thinking ?? '') + String(delta.thinking ?? '');
        else if (delta.type === 'signature_delta')
          state.block.signature =
            String(state.block.signature ?? '') + String(delta.signature ?? '');
        else if (delta.type === 'input_json_delta') state.json += String(delta.partial_json ?? '');
      }
      if (raw.type === 'content_block_stop') {
        const state = anthropic.get(Number(raw.index));
        if (state?.json) state.block.input = JSON.parse(state.json);
      }
    } else {
      const candidate = object(array(raw.candidates)[0]);
      items.push(...array(object(candidate.content).parts));
    }
  }
  if (provider === 'openai' && !items.length) items = [...openai.values()];
  if (provider === 'anthropic')
    items = [...anthropic].sort(([a], [b]) => a - b).map(([, s]) => s.block);
  const calls: NativeToolCall[] = [];
  for (const [index, value] of items.entries()) {
    const item = object(value);
    if (provider === 'openai' && item.type === 'function_call') {
      if (
        typeof item.call_id !== 'string' ||
        typeof item.name !== 'string' ||
        typeof item.arguments !== 'string'
      )
        throw new Error('NATIVE_TOOL_INCOMPLETE');
      let args: unknown;
      try {
        args = JSON.parse(item.arguments);
      } catch {
        args = item.arguments;
      }
      calls.push({ id: item.call_id, providerId: item.call_id, name: item.name, arguments: args });
    } else if (provider === 'anthropic' && item.type === 'tool_use') {
      if (typeof item.id !== 'string' || typeof item.name !== 'string')
        throw new Error('NATIVE_TOOL_INCOMPLETE');
      calls.push({ id: item.id, providerId: item.id, name: item.name, arguments: item.input });
    } else if (provider === 'google' && item.functionCall) {
      const call = object(item.functionCall);
      if (typeof call.name !== 'string') throw new Error('NATIVE_TOOL_INCOMPLETE');
      const providerId = typeof call.id === 'string' ? call.id : null;
      calls.push({
        id: providerId ?? `local-call-${index}`,
        providerId,
        name: call.name,
        arguments: call.args ?? {},
      });
    }
  }
  if (calls.length > 8 || new Set(calls.map((c) => c.id)).size !== calls.length)
    throw new Error('NATIVE_TOOL_BATCH_INVALID');
  return { version: 1, provider, items: JSON.parse(canonicalJson(items)), calls };
}

export interface NativeExchange {
  user: string;
  completion: NativeCompletion;
  results: Array<{ callId: string; content: string; failed: boolean }>;
}

/**
 * One function declaration as the provider will receive it.
 *
 * `parameters` is the schema of the *arguments object*: the wrapper form wraps one
 * of these inside `{call: …}`, while per-tool mode sends each tool on its own.
 */
export interface NativeToolDeclaration {
  name: string;
  description: string;
  parameters: unknown;
}

/** Transport names must fit the common provider alphabet. Runtime receipts keep logical names. */
export function nativeToolWireName(name: string): string {
  return name.includes('.') ? name.replaceAll('_', '__').replaceAll('.', '_') : name;
}

function nativeHistoryItems(completion: NativeCompletion): unknown[] {
  return completion.items.map((raw) => {
    const item = object(raw);
    if (
      (item.type === 'function_call' || item.type === 'tool_use') &&
      typeof item.name === 'string'
    )
      return { ...item, name: nativeToolWireName(item.name) };
    const call = object(item.functionCall);
    if (typeof call.name === 'string')
      return { ...item, functionCall: { ...call, name: nativeToolWireName(call.name) } };
    return raw;
  });
}

export function buildNativeConversation(input: {
  provider: ProviderKind;
  prompt: string;
  instructions: string;
  maxOutputTokens: number;
  exchanges: NativeExchange[];
  /** Legacy wrapper: one `horae_tool` whose `call` is a `oneOf` over the grants. */
  toolSchema?: unknown;
  /** Per-tool surface: each granted tool is its own function declaration. */
  tools?: readonly NativeToolDeclaration[];
  /** A host control can accompany either tool surface. Its admission is handled by the kernel. */
  control?: NativeToolDeclaration;
  coordinationSchema?: unknown;
}): ProviderRequest {
  const { provider, prompt, instructions, exchanges, toolSchema } = input;
  const wrapper: NativeToolDeclaration = {
    name: 'horae_tool',
    description:
      'Propose a tool call within the currently granted scope. The runtime returns its actual result.',
    parameters: {
      type: 'object',
      properties: {
        call: toolSchema,
        ...(input.coordinationSchema ? { coordination: input.coordinationSchema } : {}),
        knowledgeTarget: {
          type: 'object',
          properties: {
            collectionId: { type: 'string' },
            generationHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          },
          required: ['collectionId', 'generationHash'],
          additionalProperties: false,
        },
      },
      required: ['call'],
      additionalProperties: false,
    },
  };
  const tools = input.tools?.length ? input.tools : toolSchema ? [wrapper] : [];
  const declarations = [...tools, ...(input.control ? [input.control] : [])].map((tool) => ({
    ...tool,
    name: nativeToolWireName(tool.name),
  }));
  const verify = (e: NativeExchange) => {
    if (e.completion.provider !== provider) throw new Error('NATIVE_PROVIDER_CHANGED');
    if (
      e.results.length !== e.completion.calls.length ||
      e.completion.calls.some((c) => !e.results.some((r) => r.callId === c.id))
    )
      throw new Error('NATIVE_TOOL_RESULTS_PENDING');
  };
  exchanges.forEach(verify);
  let body: Obj;
  if (provider === 'openai') {
    const items: unknown[] = [];
    for (const e of exchanges) {
      items.push({ role: 'user', content: e.user }, ...nativeHistoryItems(e.completion));
      for (const call of e.completion.calls)
        items.push({
          type: 'function_call_output',
          call_id: call.providerId,
          output: e.results.find((r) => r.callId === call.id)!.content,
        });
    }
    items.push({ role: 'user', content: prompt });
    body = {
      instructions,
      input: items,
      include: ['reasoning.encrypted_content'],
      ...(declarations.length
        ? {
            tools: declarations.map((declaration) => ({
              type: 'function',
              name: declaration.name,
              description: declaration.description,
              parameters: declaration.parameters,
              strict: false,
            })),
          }
        : {}),
    };
  } else if (provider === 'anthropic') {
    const messages: unknown[] = [];
    for (const e of exchanges) {
      messages.push({ role: 'user', content: e.user });
      if (e.completion.items.length)
        messages.push({ role: 'assistant', content: nativeHistoryItems(e.completion) });
      if (e.results.length)
        messages.push({
          role: 'user',
          content: e.completion.calls.map((call) => {
            const r = e.results.find((r) => r.callId === call.id)!;
            return {
              type: 'tool_result',
              tool_use_id: call.providerId,
              content: r.content,
              is_error: r.failed,
            };
          }),
        });
    }
    messages.push({ role: 'user', content: prompt });
    body = {
      system: instructions,
      messages,
      ...(declarations.length
        ? {
            tools: declarations.map((declaration) => ({
              name: declaration.name,
              description: declaration.description,
              input_schema: declaration.parameters,
            })),
          }
        : {}),
    };
  } else {
    const contents: unknown[] = [];
    for (const e of exchanges) {
      contents.push({ role: 'user', parts: [{ text: e.user }] });
      if (e.completion.items.length)
        contents.push({ role: 'model', parts: nativeHistoryItems(e.completion) });
      if (e.results.length)
        contents.push({
          role: 'user',
          parts: e.completion.calls.map((call) => {
            const r = e.results.find((r) => r.callId === call.id)!;
            return {
              functionResponse: {
                name: nativeToolWireName(call.name),
                ...(call.providerId ? { id: call.providerId } : {}),
                response: { result: r.content, error: r.failed },
              },
            };
          }),
        });
    }
    contents.push({ role: 'user', parts: [{ text: prompt }] });
    body = {
      contents,
      config: {
        systemInstruction: instructions,
        ...(declarations.length
          ? {
              tools: [
                {
                  functionDeclarations: declarations.map((declaration) => ({
                    name: declaration.name,
                    description: declaration.description,
                    parametersJsonSchema: declaration.parameters,
                  })),
                },
              ],
            }
          : {}),
      },
    };
  }
  return { prompt, maxOutputTokens: input.maxOutputTokens, native: { provider, body } };
}
