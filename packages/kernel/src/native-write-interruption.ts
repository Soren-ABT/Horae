import { nativeToolWireName } from '../../providers/src/native-conversation.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { declaresNativeFunction } from './native-dialogue-control.js';
import { filePin, issuedCodingChat, resolveReceiptPins } from './coding-chat-receipts.js';

type Issued = ReturnType<typeof issuedCodingChat>;
type Item = Record<string, unknown>;
const record = (x: unknown): x is Item => !!x && typeof x === 'object' && !Array.isArray(x);
const obj = (x: unknown): Item => (record(x) ? x : {});
const validId = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0;
const wireName = nativeToolWireName('workspace.edit');

// Some protocols only include an incomplete call in the terminal snapshot.
// Normalization deliberately does not emit a runnable tool event for it.
export function containsCallOrRefusal(events: readonly unknown[]) {
  for (const event of events) {
    const frame = obj(obj(event).raw);
    const response = obj(frame.response);
    if (
      response.chatToolProtocolError === true ||
      obj(frame.item).type === 'function_call' ||
      String(frame.type).startsWith('response.function_call_arguments.') ||
      String(frame.type).startsWith('response.refusal.')
    )
      return true;
    if (
      Array.isArray(response.output) &&
      response.output.some(
        (part) =>
          obj(part).type === 'function_call' ||
          (Array.isArray(part?.content) &&
            part.content.some((block: unknown) => obj(block).type === 'refusal')),
      )
    )
      return true;
    const blocks = obj(frame.message).content;
    if (
      obj(frame.delta).type === 'input_json_delta' ||
      obj(frame.content_block).type === 'tool_use' ||
      (Array.isArray(blocks) && blocks.some((block) => obj(block).type === 'tool_use'))
    )
      return true;
    if (
      Array.isArray(frame.candidates) &&
      frame.candidates.some((candidate) => {
        const parts = obj(obj(candidate).content).parts;
        return Array.isArray(parts) && parts.some((part) => 'functionCall' in obj(part));
      })
    )
      return true;
  }
  return false;
}

// Only a sealed Chat transport can distinguish "no call" from malformed calls.
// Other transport protocol errors retain their existing stop behavior.
export function absentChatCall(events: readonly unknown[]): boolean {
  const last = obj(events.at(-1));
  const raw = obj(last.raw);
  const response = obj(raw.response);
  return (
    last.provider === 'openai' &&
    raw.type === 'response.completed' &&
    response.chatToolProtocolError === true &&
    response.chatToolCallMissing === true &&
    Array.isArray(response.output) &&
    response.output.every((item) => obj(item).type === 'message')
  );
}

export function contradictoryChatFinish(events: readonly unknown[]): boolean {
  const last = obj(events.at(-1));
  const raw = obj(last.raw);
  const response = obj(raw.response);
  return (
    last.provider === 'openai' &&
    raw.type === 'response.completed' &&
    response.chatToolProtocolError === true &&
    response.chatToolFinishMismatch === true &&
    Array.isArray(response.output) &&
    response.output.some((item) => obj(item).type === 'function_call')
  );
}

function unfinishedString(input: string, start: number): boolean {
  if (input[start] !== '"') return false;
  for (let i = start + 1; i < input.length; i++) {
    if (input[i] === '"' || input.charCodeAt(i) < 32) return false;
    if (input[i] !== '\\') continue;
    if (++i === input.length) break;
    if (input[i] === 'u') {
      if (!/^[a-f\d]{0,4}$/i.test(input.slice(i + 1, i + 5))) return false;
      i += 4;
    } else if (!'"\\/bfnrt'.includes(input[i]!)) return false;
  }
  return true;
}

// Recognize only a cut inside the first edit's string value. Bound the header
// scan and never reconstruct, store or dispatch any portion of the arguments.
export function interruptedEditArguments(args: unknown, issued?: Issued): boolean {
  if (typeof args !== 'string') return false;
  const header = args.slice(0, 4096);
  const start =
    /^\s*\{\s*(?:"expectedRevisionHash"\s*:\s*"([a-f0-9]{64}|@[0-9]{1,6})"\s*,\s*)?"edits"\s*:\s*\[\s*\{/.exec(
      header,
    );
  if (!start) return false;
  const revision = start[1];
  if (
    revision?.startsWith('@') &&
    (!issued ||
      issued.fullRevision ||
      !record(issued.packet.workspaceAccess) ||
      issued.pins.get(revision)?.revision !== issued.packet.workspaceAccess.revisionHash)
  )
    return false;
  const key = /\s*"(op|path|expectedHash|content|oldText|newText)"\s*:\s*/y;
  const value = /(null|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[a-fA-F\d]{4}))*")\s*,/y;
  const seen = new Set<string>();
  let op: string | undefined;
  let path: string | undefined, alias: string | undefined;
  key.lastIndex = start[0].length;
  for (;;) {
    const field = key.exec(header)?.[1];
    if (!field || seen.has(field)) return false;
    seen.add(field);
    value.lastIndex = key.lastIndex;
    const token = value.exec(header)?.[1];
    if (token === undefined) {
      if (alias && (!issued || !path || op === 'create' || !filePin(issued.pins, alias, path)))
        return false;
      const body =
        op === 'replace'
          ? field === 'oldText' || field === 'newText'
          : (op === 'create' || op === 'write' || op === 'append') && field === 'content';
      return body && unfinishedString(args, key.lastIndex);
    }
    if (field === 'op') op = token.slice(1, -1);
    if (field === 'path' && (token === 'null' || token === '""')) return false;
    if (field === 'path') path = JSON.parse(token);
    if (field === 'expectedHash' && token !== 'null' && !/^"[a-f\d]{64}"$/.test(token)) {
      if (!issued || !/^"@[0-9]{1,6}"$/.test(token)) return false;
      alias = token.slice(1, -1);
    }
    if (field === 'content' || field === 'newText') return false;
    if (field === 'oldText' && (op !== 'replace' || token === 'null')) return false;
    key.lastIndex = value.lastIndex;
  }
}

// A provider may report length immediately after the closing brace. Require a
// single unambiguous edit, but return only the need for a fresh proposal.
export function closedEditArguments(value: unknown, issued?: Issued): boolean {
  try {
    if (typeof value === 'string' && hasDuplicateJsonKeys(value)) return false;
    const parsed = WorkspaceToolCallSchema.safeParse({
      name: 'workspace.edit',
      arguments: resolveReceiptPins(typeof value === 'string' ? JSON.parse(value) : value, issued),
    });
    return (
      parsed.success &&
      parsed.data.name === 'workspace.edit' &&
      parsed.data.arguments.edits.length === 1 &&
      parsed.data.arguments.edits[0]?.op !== 'delete'
    );
  } catch {
    return false;
  }
}

function stoppedEdit(args: unknown, issued?: Issued) {
  return interruptedEditArguments(args, issued) || closedEditArguments(args, issued);
}

function anthropicWrite(events: readonly unknown[]) {
  let toolIndex: number | undefined;
  let closed = false;
  let limited = false;
  const chunks: string[] = [];
  for (const event of events) {
    const frame = obj(obj(event).raw);
    if (frame.type === 'message_start') {
      const blocks = obj(frame.message).content;
      if (!Array.isArray(blocks) || blocks.length) return false;
    }
    if (frame.type === 'content_block_start') {
      const block = obj(frame.content_block);
      if (toolIndex !== undefined) return false;
      if (block.type !== 'tool_use') continue;
      if (
        !Number.isSafeInteger(frame.index) ||
        Number(frame.index) < 0 ||
        !validId(block.id) ||
        block.name !== wireName ||
        block.providerExecuted === true ||
        !record(block.input) ||
        Object.keys(block.input).length
      )
        return false;
      toolIndex = Number(frame.index);
    }
    if (frame.type === 'content_block_delta') {
      if (obj(frame.delta).type !== 'input_json_delta') {
        if (toolIndex !== undefined) return false;
        continue;
      }
      const chunk = obj(frame.delta).partial_json;
      if (
        closed ||
        toolIndex === undefined ||
        frame.index !== toolIndex ||
        typeof chunk !== 'string'
      )
        return false;
      chunks.push(chunk);
    }
    if (frame.type === 'content_block_stop' && toolIndex !== undefined) {
      if (frame.index !== toolIndex || closed) return false;
      closed = true;
    }
    if (frame.type === 'message_delta' && obj(frame.delta).stop_reason) {
      if (!closed || limited || obj(frame.delta).stop_reason !== 'max_tokens') return false;
      limited = true;
    }
  }
  return limited && stoppedEdit(chunks.join(''));
}

function responsesWrite(events: readonly unknown[], issued?: Issued) {
  let started: Item | undefined;
  const chunks: string[] = [];
  for (const [index, event] of events.entries()) {
    const frame = obj(obj(event).raw);
    const item = obj(frame.item);
    if (item.type === 'function_call') {
      if (
        started ||
        frame.type !== 'response.output_item.added' ||
        !validId(item.call_id) ||
        item.name !== wireName ||
        item.providerExecuted === true ||
        item.status === 'completed' ||
        (item.arguments !== undefined && item.arguments !== '')
      )
        return false;
      started = item;
    }
    if (
      frame.type === 'response.function_call_arguments.done' ||
      frame.type === 'response.refusal.delta'
    )
      return false;
    if (frame.type === 'response.function_call_arguments.delta') {
      if (
        !started ||
        !validId(started.id) ||
        frame.item_id !== started.id ||
        typeof frame.delta !== 'string'
      )
        return false;
      chunks.push(frame.delta);
    }
    if (frame.type !== 'response.incomplete') continue;
    const response = obj(frame.response);
    if (
      index !== events.length - 1 ||
      response.status !== 'incomplete' ||
      response.chatToolProtocolError === true ||
      obj(response.incomplete_details).reason !== 'max_output_tokens' ||
      !Array.isArray(response.output)
    )
      return false;
    if (
      response.output.some(
        (part) =>
          Array.isArray(part?.content) &&
          part.content.some((block: unknown) => obj(block).type === 'refusal'),
      )
    )
      return false;
    const calls = response.output.map(obj).filter((part) => part.type === 'function_call');
    const call = calls[0];
    return (
      calls.length === 1 &&
      !!call &&
      call.status === 'incomplete' &&
      call.name === wireName &&
      call.providerExecuted !== true &&
      validId(call.call_id) &&
      (call.id === undefined || validId(call.id)) &&
      (!started || (started.call_id === call.call_id && started.id === call.id)) &&
      (!chunks.length || chunks.join('') === call.arguments) &&
      stoppedEdit(call.arguments, issued)
    );
  }
  return false;
}

function googleWrite(events: readonly unknown[]) {
  let found = false;
  let limited = false;
  for (const event of events) {
    const raw = obj(obj(event).raw);
    if (obj(raw.promptFeedback).blockReason) return false;
    if (!Array.isArray(raw.candidates) || !raw.candidates.length) continue;
    if (limited || raw.candidates.length !== 1) return false;
    const candidate = obj(raw.candidates[0]);
    const parts = obj(candidate.content).parts;
    if (Array.isArray(parts))
      for (const part of parts) {
        if (!obj(part).functionCall) continue;
        const call = obj(obj(part).functionCall);
        if (
          found ||
          call.name !== wireName ||
          call.providerExecuted === true ||
          (call.id !== undefined && !validId(call.id)) ||
          !closedEditArguments(call.args)
        )
          return false;
        found = true;
      }
    if (candidate.finishReason) {
      if (candidate.finishReason !== 'MAX_TOKENS') return false;
      limited = true;
    }
  }
  return found && limited;
}

/** Called only after validated terminal truncation, before any tool admission. */
export function interruptedNativeWrite(
  native: ProviderRequest['native'],
  events: readonly unknown[],
  request?: ProviderRequest,
) {
  if (!native || !declaresNativeFunction(native, wireName)) return false;
  if (native.provider === 'anthropic') return anthropicWrite(events);
  if (native.provider === 'google') return googleWrite(events);
  return (
    native.provider === 'openai' &&
    responsesWrite(events, request?.native === native ? issuedCodingChat(request) : undefined)
  );
}
