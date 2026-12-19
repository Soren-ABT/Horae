import { expect, it } from 'vitest';
import { nativeTextCandidate } from '../packages/kernel/src/native-text-candidate.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import { nativeDialogueDeclaration } from '../packages/kernel/src/native-dialogue-control.js';
import { isTextToolEnvelope } from '../packages/kernel/src/text-tool-proposal.js';

it('keeps a quoted discussion request as text without dispatching a function or requesting a rewrite', () => {
  const request = buildNativeConversation({
    provider: 'anthropic',
    prompt: '解释这段 JSON。',
    instructions: 'Answer the user.',
    maxOutputTokens: 128,
    exchanges: [],
    tools: [nativeDialogueDeclaration],
  });
  const json = JSON.stringify({ kind: 'request_reasoning', message: '我刚启动了双助手讨论。' });
  expect(nativeTextCandidate(request, json)).toBeNull();
  const reply = JSON.stringify({ kind: 'candidate', message: '两位助手分别判断后，建议稍候。' });
  expect(nativeTextCandidate(request, reply)).toBe(reply);
});

const textRequest = { prompt: 'Inspect the files.', maxOutputTokens: 100 };
const list = { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } };
const toolEnvelope = {
  version: 1,
  kind: 'tool',
  message: '先查看目录。',
  frontier: { summary: '', nextSteps: [], unresolved: [] },
};
const wire = JSON.stringify({ ...toolEnvelope, toolCall: list });
const fence = (content: string) => ['```json', content, '```'].join('\n');

it('normalizes the whole text tool proposal without accepting a partial or ambiguous batch', () => {
  const canonical = { ...toolEnvelope, tool: list };
  expect(JSON.parse(nativeTextCandidate(textRequest, wire)!)).toEqual(canonical);
  expect(JSON.parse(nativeTextCandidate(textRequest, null, fence(wire))!)).toEqual(canonical);
  const batch = { ...toolEnvelope, toolCall: list, toolBatch: [list] };
  expect(JSON.parse(nativeTextCandidate(textRequest, JSON.stringify(batch))!)).toEqual({
    ...canonical,
    toolBatch: [list],
  });
  for (const malformed of [
    { ...toolEnvelope, tool: list, toolCall: list },
    { ...toolEnvelope, toolCall: { ...list, arguments: { limit: 101 } } },
    { ...batch, toolBatch: [{ name: 'bogus.tool', arguments: {} }] },
    { ...toolEnvelope, frontier: null, toolCall: list },
  ]) {
    const text = JSON.stringify(malformed);
    expect(nativeTextCandidate(textRequest, text)).toBeNull();
    expect(isTextToolEnvelope(fence(text))).toBe(true);
  }
  const broken = wire.slice(0, -2);
  expect(isTextToolEnvelope(broken)).toBe(true);
  expect(isTextToolEnvelope(fence(broken))).toBe(true);
  expect(isTextToolEnvelope('```json\n' + wire)).toBe(true);
  expect(nativeTextCandidate(textRequest, null, '```json\n' + wire)).toBeNull();
  expect(isTextToolEnvelope(fence(wire) + '\n解释这个示例。')).toBe(false);
  expect(nativeTextCandidate(textRequest, null, broken)).toBeNull();
});

it('preserves ordinary JSON and code, and never derives an executable native call from assistant text', () => {
  const native = buildNativeConversation({
    ...textRequest,
    provider: 'anthropic',
    instructions: 'Answer normally.',
    exchanges: [],
    tools: [],
  });
  for (const text of [wire, JSON.stringify({ ...toolEnvelope, tool: list })]) {
    expect(nativeTextCandidate(native, text)).toBeNull();
    expect(nativeTextCandidate(native, null, fence(text))).toBeNull();
  }
  for (const text of [
    JSON.stringify({ kind: 'tool', name: 'hammer' }),
    JSON.stringify({ sample: JSON.parse(wire) }),
  ]) {
    expect(isTextToolEnvelope(text)).toBe(false);
    expect(nativeTextCandidate(native, text)).toBe(text);
  }
  expect(isTextToolEnvelope('示例如下\n' + fence(wire))).toBe(false);
});
