import { describe, expect, it } from 'vitest';
import { AnswerTextStream } from '../packages/contracts/src/answer-text-stream.js';
import { inspectTextToolEnvelope } from '../packages/contracts/src/text-tool-envelope.js';
import { nativeTextCandidate } from '../packages/kernel/src/native-text-candidate.js';
import {
  missingNativeCall,
  nativeToolProposal,
} from '../packages/kernel/src/native-tool-proposal.js';
import {
  buildNativeConversation,
  completedNativeItems,
} from '../packages/providers/src/native-conversation.js';

const request = { prompt: '创建独立文件', maxOutputTokens: 1024 };
const native = buildNativeConversation({
  ...request,
  provider: 'openai',
  instructions: '',
  exchanges: [],
  tools: [{ name: 'workspace.edit', parameters: { type: 'object' }, description: 'Edit' }],
});
const message = '我先核对文件。';
const proposal = {
  version: 1,
  kind: 'tool',
  message,
  tool: {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: 'a'.repeat(64),
      edits: [{ op: 'create', path: '综述.tex', expectedHash: null, content: 'PRIVATE_BODY' }],
    },
  },
  frontier: { summary: 'PRIVATE_STATE', nextSteps: [], unresolved: [] },
};
const wire = JSON.stringify(proposal);
const fence = (text: string) => ['\x60\x60\x60json', text, '\x60\x60\x60'].join('\n');
function completion(text: string) {
  const messageItem = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
  return completedNativeItems('openai', [
    {
      type: 'native',
      provider: 'openai',
      raw: { type: 'response.completed', response: { output: [messageItem] } },
    },
  ]);
}

function checkPublicText(input: string, expected: string, nativeTools: boolean) {
  for (const width of [1, 2, 7, 31, input.length]) {
    const stream = new AnswerTextStream(false, nativeTools);
    let visible = '';
    for (let offset = 0; offset < input.length; offset += width) {
      visible += stream.push(input.slice(offset, offset + width));
      if (!expected.startsWith(visible)) throw new Error('Unexpected public bytes at ' + offset);
    }
    expect(visible + stream.finish()).toBe(expected);
  }
}

describe('separate native calls, misplaced tool text and documentation', () => {
  it('treats a bare complete proposal on native STOP as a missing call, never as an edit', () => {
    const ended = completion(wire);
    expect(ended.calls).toEqual([]);
    expect(missingNativeCall(ended, 'complete', wire)).toBe(true);
    expect(nativeToolProposal(ended)).toBeNull();
    expect(nativeTextCandidate(native, wire, wire)).toBeNull();
    checkPublicText(wire, '', true);
    // Only a text-transport request can still use the original exact envelope.
    expect(JSON.parse(nativeTextCandidate(request, wire, wire)!)).toEqual(proposal);
    const publicMessage = message + '\n';
    expect(JSON.parse(nativeTextCandidate(request, null, publicMessage + wire)!)).toEqual(proposal);
  });

  it.each([
    ['short insertion', '我会先核对文件。\n\n'],
    ['one-character substitution', '我先核对文档。\r\n'],
    ['joined', message],
    ['joined with one extra character', '我会先核对文件。'],
  ])('keeps the %s prefix but never an actionable candidate', (_name, prefix) => {
    const readable = JSON.stringify(proposal, null, 2);
    for (const body of [
      wire,
      readable,
      wire.slice(0, wire.indexOf('PRIVATE_BODY') + 4),
      readable.slice(0, readable.indexOf('PRIVATE_BODY') + 4),
    ]) {
      const input = prefix + body;
      expect(inspectTextToolEnvelope(input)).toMatchObject({
        kind: 'malformed',
        commentary: prefix.trim(),
      });
      expect(missingNativeCall(completion(input), 'complete', input)).toBe(true);
      for (const target of [native, request]) {
        expect(nativeTextCandidate(target, wire, input)).toBeNull();
        checkPublicText(input, prefix, target === native);
      }
    }
  });

  it('honors every split across the inline opening, including braces in ordinary notation', () => {
    const intro = '我先核对 \\frac{1}{2} 和{文件}。';
    const body = JSON.stringify({ ...proposal, message: intro }, null, 2);
    const raw = intro + body;
    for (let offset = 0; offset <= raw.length; offset++) {
      const stream = new AnswerTextStream();
      const shown = stream.push(raw.slice(0, offset)) + stream.push(raw.slice(offset));
      expect(shown + stream.finish()).toBe(intro);
    }
    expect(nativeTextCandidate(request, null, raw)).toBeNull();
  });

  it('keeps explicit examples, user data and code visible, including during native chat', () => {
    for (const input of [
      '示例如下。\n' + wire,
      'Here is the JSON schema example.\n' + fence(wire),
      'For example: ' + wire,
      JSON.stringify({ example: proposal }),
      '{"version":1,"kind":"tool","message":"hammer","size":10}',
      '给定集合 A={1,2}，接着是未闭合的文本 {',
      'const sample = ' + wire + ';',
    ]) {
      expect(missingNativeCall(completion(input), 'complete', input)).toBe(false);
      expect(nativeTextCandidate(request, null, input)).toBeNull();
      for (const mode of [true, false]) checkPublicText(input, input, mode);
    }
    const code = fence(wire);
    expect(missingNativeCall(completion(code), 'complete', code)).toBe(false);
    checkPublicText(code, code, true);
    expect(nativeTextCandidate(native, wire, code)).toBeNull();
  });
});
