import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ProviderKind, ProviderRequest } from './types.js';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
export { NativeCompletionError } from './native-completion-items.js';
import {
  confirmedNativeItems,
  NativeCompletionError,
  type NativeToolCall,
} from './native-completion-items.js';
export type { NativeToolCall } from './native-completion-items.js';
export interface NativeCompletion {
  version: 1;
  provider: ProviderKind;
  items: unknown[];
  calls: NativeToolCall[];
  toolBatchMode?:
    | 'isolated-reads-v1'
    | 'isolated-reads-v2'
    | 'atomic-replacements-v1'
    | 'atomic-disjoint-v1'
    | 'atomic-disjoint-v2';
}

/** Only call after collectModelEvidence established a complete, valid native terminal. */
export function completedNativeItems(
  provider: ProviderKind,
  events: Iterable<unknown>,
): NativeCompletion {
  try {
    const { items, calls } = confirmedNativeItems(provider, events);
    const completion: NativeCompletion = {
      version: 1,
      provider,
      items,
      calls,
      ...(calls.length > 1 && { toolBatchMode: 'isolated-reads-v2' as const }),
    };
    // OpenAI keeps arguments as strings in items. Validate the decoded calls too,
    // before handing any part of the batch to the model-result transaction.
    return JSON.parse(canonicalJson(completion)) as NativeCompletion;
  } catch (error) {
    if (error instanceof HoraeError && error.code === 'INVALID_JSON')
      throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
    throw error;
  }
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
      return {
        ...item,
        name: nativeToolWireName(item.name),
        ...(item.type === 'tool_use' &&
        (item.input == null || typeof item.input !== 'object' || Array.isArray(item.input))
          ? { input: { invalidArguments: item.input ?? null } }
          : {}),
      };
    const call = object(item.functionCall);
    if (typeof call.name === 'string')
      return { ...item, functionCall: { ...call, name: nativeToolWireName(call.name) } };
    return raw;
  });
}

interface NativeConversationInput {
  provider: ProviderKind;
  prompt: string;
  instructions: string;
  maxOutputTokens: number;
  exchanges: NativeExchange[];
  /** Legacy wrapper: one `horae_tool` whose `call` is a `oneOf` over the grants. */
  toolSchema?: unknown;
  /** Per-tool surface: each granted tool is its own function declaration. */
  tools?: readonly NativeToolDeclaration[];
  /** Host controls can accompany either tool surface. Admission is handled by the kernel. */
  control?: NativeToolDeclaration | readonly NativeToolDeclaration[];
  coordinationSchema?: unknown;
}

function nativeDeclarations(input: NativeConversationInput) {
  const { toolSchema } = input;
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
  const controls = !input.control ? [] : 'name' in input.control ? [input.control] : input.control;
  return [...tools, ...controls].map((tool) => ({
    ...tool,
    name: nativeToolWireName(tool.name),
  }));
}

export function buildNativeConversation(input: NativeConversationInput): ProviderRequest {
  const { provider, prompt, instructions, exchanges } = input;
  const declarations = nativeDeclarations(input);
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
