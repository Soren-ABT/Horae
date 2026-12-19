import { canonicalJson } from '../../contracts/src/index.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import type { ProviderKind } from './types.js';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export class NativeCompletionError extends Error {}

export interface NativeToolCall {
  id: string;
  providerId: string | null;
  name: string;
  arguments: unknown;
  notDeclared?: true;
}

function parsedArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (hasDuplicateJsonKeys(raw)) throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
  return value;
}

function readCall(provider: ProviderKind, item: Obj, index: number): NativeToolCall | undefined {
  const google = object(item.functionCall);
  const call = provider === 'google' ? google : item;
  if (item.providerExecuted === true || call.providerExecuted === true)
    throw new NativeCompletionError('NATIVE_TOOL_PROVIDER_EXECUTED');
  let args: unknown, id: unknown;
  if (provider === 'openai' && item.type === 'function_call') {
    if (
      (item.status !== undefined && item.status !== 'completed') ||
      typeof item.arguments !== 'string'
    )
      throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
    id = item.call_id;
    args = parsedArguments(item.arguments);
  } else if (provider === 'anthropic' && item.type === 'tool_use') {
    if (item.input === undefined) throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
    id = item.id;
    args = item.input;
  } else if (provider === 'google' && item.functionCall) {
    if (google.partialArgs !== undefined || google.willContinue === true)
      throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
    id = google.id;
    args = google.args === undefined ? {} : google.args;
  } else return;
  if (
    typeof call.name !== 'string' ||
    !call.name.trim() ||
    ((provider !== 'google' || id !== undefined) && (typeof id !== 'string' || !id.trim()))
  )
    throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
  const providerId = typeof id === 'string' ? id : null;
  return { id: providerId ?? `local-call-${index}`, providerId, name: call.name, arguments: args };
}

class ResponsesItems {
  private readonly pending = new Map<string, { item: Obj; finalArguments?: string }>();
  private readonly done = new Map<string, Obj>();
  private output: unknown[] = [];
  private complete = false;

  observe(raw: Obj) {
    const item = object(raw.item);
    const key = String(item.id ?? item.call_id ?? raw.output_index);
    if (raw.type === 'response.output_item.added' && item.type === 'function_call') {
      if (this.done.has(key)) throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
      if (item.providerExecuted === true)
        throw new NativeCompletionError('NATIVE_TOOL_PROVIDER_EXECUTED');
      const previous = this.pending.get(key);
      if (previous && canonicalJson(previous.item) !== canonicalJson(item))
        throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
      if (!previous) this.pending.set(key, { item });
    }
    if (raw.type === 'response.function_call_arguments.done') {
      const pending = this.pending.get(String(raw.item_id ?? raw.output_index));
      if (pending && typeof raw.arguments === 'string') {
        if (pending.finalArguments !== undefined && pending.finalArguments !== raw.arguments)
          throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
        pending.finalArguments = raw.arguments;
      }
    }
    if (raw.type === 'response.output_item.done') {
      const previous = this.done.get(key);
      if (previous && !sameCompletedItem(previous, item))
        throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
      this.done.set(key, item);
      this.confirm(key, item);
    }
    if (raw.type === 'response.completed') {
      if (object(raw.response).chatToolProtocolError === true)
        throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
      this.complete = true;
      this.output = array(object(raw.response).output);
    }
  }

  private confirm(key: string, item: Obj) {
    const announced = this.pending.get(key)?.item;
    if (!announced) return;
    if (
      item.type !== 'function_call' ||
      (announced.call_id !== undefined && announced.call_id !== item.call_id) ||
      (announced.name && announced.name !== item.name)
    )
      throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
    this.pending.delete(key);
  }

  items(): unknown[] {
    const consumed = new Set<string>();
    for (const value of this.output) {
      const item = object(value);
      const key = String(item.id ?? item.call_id);
      this.confirm(key, item);
      const previous = this.done.get(key);
      if (previous?.type === 'function_call' && !sameCompletedItem(previous, item))
        throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
      if (item.type === 'function_call') {
        if ((previous && previous.type !== 'function_call') || (!previous && consumed.has(key)))
          throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
        this.done.set(key, item);
      }
      consumed.add(key);
    }
    for (const [key, { item, finalArguments }] of this.pending) {
      if (!this.complete || finalArguments === undefined)
        throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
      this.done.set(key, { ...item, status: 'completed', arguments: finalArguments });
    }
    // Preserve confirmed calls on compatible routes that omit them from the terminal snapshot.
    return this.output.length
      ? [
          ...this.output,
          ...[...this.done]
            .filter(([key, item]) => !consumed.has(key) && item.type === 'function_call')
            .map(([, item]) => item),
        ]
      : [...this.done.values()];
  }
}

function sameCompletedItem(first: Obj, next: Obj): boolean {
  if (first.type !== next.type) return false;
  return first.type === 'function_call'
    ? canonicalJson(readCall('openai', first, 0)) === canonicalJson(readCall('openai', next, 0))
    : canonicalJson(first) === canonicalJson(next);
}

class AnthropicItems {
  private readonly blocks = new Map<number, { block: Obj; json: string; open: boolean }>();

  observe(raw: Obj) {
    if (raw.type === 'message_start') {
      array(object(raw.message).content).forEach((block, index) =>
        this.blocks.set(index, { block: structuredClone(object(block)), json: '', open: false }),
      );
      return;
    }
    if (
      !['content_block_start', 'content_block_delta', 'content_block_stop'].includes(
        String(raw.type),
      )
    )
      return;
    if (!Number.isSafeInteger(raw.index) || Number(raw.index) < 0)
      throw new NativeCompletionError('NATIVE_BLOCK_PAIR_MISSING');
    const index = Number(raw.index);
    const state = this.blocks.get(index);
    if (raw.type === 'content_block_start') {
      if (state) throw new NativeCompletionError('NATIVE_BLOCK_REPEATED');
      this.blocks.set(index, {
        block: structuredClone(object(raw.content_block)),
        json: '',
        open: true,
      });
      return;
    }
    if (!state?.open) throw new NativeCompletionError('NATIVE_BLOCK_PAIR_MISSING');
    if (raw.type === 'content_block_stop') {
      state.open = false;
      if (state.json) state.block.input = parsedArguments(state.json);
      return;
    }
    const delta = object(raw.delta);
    if (delta.type === 'input_json_delta') {
      if (state.block.type !== 'tool_use' || typeof delta.partial_json !== 'string')
        throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
      if (Object.keys(object(state.block.input)).length)
        throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
      state.json += delta.partial_json;
    } else {
      const key = { text_delta: 'text', thinking_delta: 'thinking', signature_delta: 'signature' }[
        String(delta.type)
      ];
      if (key) state.block[key] = String(state.block[key] ?? '') + String(delta[key] ?? '');
    }
  }

  items(): Obj[] {
    return [...this.blocks]
      .sort(([a], [b]) => a - b)
      .map(([, state]) => {
        if (state.open && state.block.type === 'tool_use')
          throw new NativeCompletionError('NATIVE_TOOL_INCOMPLETE');
        return state.block;
      });
  }
}

/** Native chronology is checked by collectModelEvidence; reconstruct only confirmed call items. */
export function confirmedNativeItems(provider: ProviderKind, events: Iterable<unknown>) {
  const responses = new ResponsesItems(),
    anthropic = new AnthropicItems(),
    google: unknown[] = [];
  for (const envelope of events) {
    const e = object(envelope);
    if (e.type !== 'native' || e.provider !== provider) continue;
    const raw = object(e.raw);
    if (provider === 'openai') responses.observe(raw);
    else if (provider === 'anthropic') anthropic.observe(raw);
    else google.push(...array(object(object(array(raw.candidates)[0]).content).parts));
  }
  const items =
    provider === 'openai'
      ? responses.items()
      : provider === 'anthropic'
        ? anthropic.items()
        : google;
  const calls = new Map<string, NativeToolCall>();
  const unique = items.filter((value, index) => {
    const call = readCall(provider, object(value), index);
    if (!call) return true;
    const previous = calls.get(call.id);
    if (previous && canonicalJson(previous) !== canonicalJson(call))
      throw new NativeCompletionError('NATIVE_TOOL_ID_CONFLICT');
    if (previous) return false;
    calls.set(call.id, call);
    if (calls.size > 8) throw new NativeCompletionError('NATIVE_TOOL_BATCH_INVALID');
    return true;
  });
  return { items: unique, calls: [...calls.values()] };
}
