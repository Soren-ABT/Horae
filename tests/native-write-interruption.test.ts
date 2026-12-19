import { describe, expect, it } from 'vitest';
import {
  interruptedEditArguments,
  interruptedNativeWrite,
} from '../packages/kernel/src/native-write-interruption.js';

const fragment = '{"edits":[{"op":"create","path":"draft.tex","content":"HALF_WRITE';
const name = 'workspace_edit';
const native = (provider: 'anthropic' | 'openai', offered = name) => ({
  provider,
  body: { tools: [{ name: offered }] },
});
const frames = (...events: unknown[]) => events.map((raw) => ({ type: 'native', raw }));

describe('a write interruption is only a signal to re-evaluate the task', () => {
  it('requires an unfinished string in the first edit and recognizes escaped file contents', () => {
    const hash = 'a'.repeat(64);
    for (const args of [
      fragment,
      fragment + '\\',
      fragment + '\\u00',
      fragment + '汉字'.repeat(100_000),
      fragment + '\\"quoted text\\" and \\\\latex',
      '{"expectedRevisionHash":"' +
        hash +
        '","edits":[{"path":"a","expectedHash":null,"op":"create","content":"a',
      '{"edits":[{"op":"write","content":"a',
      '{"edits":[{"op":"replace","oldText":"old","newText":"new',
      '{"edits":[{"op":"replace","oldText":"old',
    ])
      expect(interruptedEditArguments(args)).toBe(true);
    for (const args of [
      fragment + '"}]}',
      fragment + '"}',
      fragment + '"},{"op":"delete","path":"original',
      fragment + '\\q',
      fragment + '\\uG',
      fragment + '\n',
      fragment.replace('create', 'delete'),
      fragment.replace('create', 'replace'),
      fragment.replace('"op"', '"op":"delete","op"'),
      fragment.replace('"content"', '"path"'),
      fragment.replace('"content"', '"newText"'),
      fragment.replace('"content"', '"metadata"'),
      '{"example":' + fragment,
      '{"edits":[{"op":"create","content":' + fragment,
    ])
      expect(interruptedEditArguments(args), args).toBe(false);
  });

  it('requires a single closed Anthropic tool block and matching deltas before the limit', () => {
    const message = { type: 'message_start', message: { content: [] } };
    const tool = { type: 'tool_use', id: 'call', name, input: {} };
    const start = { type: 'content_block_start', index: 0, content_block: tool };
    const chunk = (partial_json: string) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json },
    });
    const close = { type: 'content_block_stop', index: 0 };
    const limit = { type: 'message_delta', delta: { stop_reason: 'max_tokens' } };
    const stop = { type: 'message_stop' };
    const valid = [start, chunk(fragment), close, limit];
    const inspect = (...events: unknown[]) =>
      interruptedNativeWrite(native('anthropic'), frames(message, ...events, stop));
    for (let i = 0; i <= fragment.length; i++)
      expect(
        inspect(start, chunk(fragment.slice(0, i)), chunk(fragment.slice(i)), close, limit),
      ).toBe(true);
    for (const invalid of [
      { input: [] },
      { input: null },
      { input: { edits: [] } },
      { id: 1 },
      { id: '' },
      { name: 'workspace_read' },
      { name: 'horae_tool' },
      { providerExecuted: true },
    ])
      expect(inspect({ ...start, content_block: { ...tool, ...invalid } }, ...valid.slice(1))).toBe(
        false,
      );
    for (const events of [
      [start, chunk(fragment), limit],
      [start, chunk(fragment), close, close, limit],
      [start, { ...chunk(fragment), index: 1 }, close, limit],
      [start, chunk(fragment), { ...close, index: 1 }, limit],
      [start, chunk(fragment), close, chunk('more'), limit],
      [
        start,
        chunk(fragment),
        close,
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      ],
      [start, chunk(fragment), close, ...valid],
      [start, chunk(fragment), close, limit, limit],
    ])
      expect(inspect(...events)).toBe(false);
    expect(
      interruptedNativeWrite(native('anthropic', 'horae_tool'), frames(message, ...valid, stop)),
    ).toBe(false);
  });

  it('rejects duplicate, conflicting, completed, refused and undeclared OpenAI calls', () => {
    const call = {
      type: 'function_call',
      name,
      id: 'item',
      call_id: 'call',
      status: 'incomplete',
      arguments: fragment,
    };
    const start = {
      type: 'response.output_item.added',
      item: { ...call, arguments: '', status: 'in_progress' },
    };
    const chunk = {
      type: 'response.function_call_arguments.delta',
      item_id: call.id,
      delta: fragment,
    };
    const terminal = (output: unknown[], extra = {}) => ({
      type: 'response.incomplete',
      response: {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output,
        ...extra,
      },
    });
    const end = terminal([call]);
    const inspect = (...events: unknown[]) =>
      interruptedNativeWrite(native('openai'), frames(...events));
    expect(inspect(start, end)).toBe(true);
    expect(inspect(start, chunk, end)).toBe(true);
    expect(inspect(end)).toBe(true);
    for (const extra of [
      { id: 'other' },
      { call_id: 'other' },
      { providerExecuted: true },
      { name: 'workspace_run' },
      { status: 'completed' },
      { arguments: fragment + '"}]}' },
    ])
      expect(inspect(start, terminal([{ ...call, ...extra }]))).toBe(false);
    for (const events of [
      [start, start, end],
      [start, end, end],
      [start, terminal([call, call])],
      [start, { ...chunk, item_id: 'other' }, end],
      [start, { ...chunk, delta: 'different' }, end],
      [start, { ...chunk, type: 'response.function_call_arguments.done' }, end],
      [start, { ...start, type: 'response.output_item.done' }, end],
      [start, terminal([call], { chatToolProtocolError: true })],
      [start, terminal([call, { type: 'message', content: [{ type: 'refusal' }] }])],
      [start, terminal([call], { incomplete_details: { reason: 'content_filter' } })],
    ])
      expect(inspect(...events)).toBe(false);
    expect(interruptedNativeWrite(native('openai', 'workspace_read'), frames(start, end))).toBe(
      false,
    );
    expect(interruptedNativeWrite(undefined, frames(start, end))).toBe(false);
  });
});
