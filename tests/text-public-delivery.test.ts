import { expect, it } from 'vitest';
import { nativeTextCandidate } from '../packages/kernel/src/native-text-candidate.js';
import { fileRequirements } from '../packages/kernel/src/file-requirements.js';
import { AnswerTextStream } from '../packages/contracts/src/answer-text-stream.js';
import { inspectTextToolEnvelope } from '../packages/contracts/src/text-tool-envelope.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';

const prompt =
  'system\nBEGIN_TASK_PACKET\n{"taskId":"local-test"}\nEND_TASK_PACKET\nReturn a proposal.';
const request = { prompt, maxOutputTokens: 2048 };
const native = buildNativeConversation({
  ...request,
  provider: 'anthropic',
  instructions: '',
  exchanges: [],
  tools: [],
});
const frontier = { summary: 'private test field', nextSteps: [], unresolved: [] };
const candidate = { version: 1, kind: 'candidate', message: 'Public words. 结果。', frontier };
const wrap = (s: string) => '\x60\x60\x60json\r\n' + s + '\r\n\x60\x60\x60';
it.each(['candidate', 'needs_input', 'progress'])(
  'matches live presentation and settlement for a whole fenced %s',
  (kind) => {
    const p = { ...candidate, kind };
    const text = wrap(JSON.stringify(p));
    for (const size of [1, 3, 51, 512]) {
      const stream = new AnswerTextStream();
      let visible = '';
      for (let i = 0; i < text.length; i += size) visible += stream.push(text.slice(i, i + size));
      visible += stream.finish();
      expect(visible).toBe(p.message);
    }
    expect(nativeTextCandidate(request, null, text)).toBe(canonicalJson(p));
    expect(nativeTextCandidate(native, null, text)).toBeNull();
  },
);
it.each([{}, { nextSteps: [] }, { unresolved: [] }])(
  'accepts an omitted non-action frontier list %j',
  (fields) => {
    const value = { ...candidate, frontier: { summary: frontier.summary, ...fields } };
    expect(nativeTextCandidate(request, canonicalJson(value), JSON.stringify(value))).toBe(
      canonicalJson(candidate),
    );
  },
);
it.each([
  'Documentation:\n' + wrap(JSON.stringify(candidate)),
  wrap(JSON.stringify(candidate)) + '\nmore',
  wrap(JSON.stringify({ ...candidate, tool: { name: 'workspace.edit', arguments: {} } })),
  wrap(JSON.stringify({ ...candidate, goalProgress: { state: 'COMPLETE' } })),
  wrap(JSON.stringify({ ...candidate, kind: 'cluster' })),
  wrap(JSON.stringify({ ...candidate, frontier: { summary: 'x', nextSteps: 'invalid' } })),
  wrap(JSON.stringify(candidate).replace('"version":1', '"version":1,"version":1')),
  wrap(JSON.stringify(candidate).replace('"message":', '"message":"ambiguous","message":')),
  wrap(JSON.stringify(candidate).slice(0, -2)),
  JSON.stringify(candidate) + '\n' + JSON.stringify(candidate),
])('does not promote examples, unknown fields or ambiguous data to actions (%#)', (text) => {
  expect(nativeTextCandidate(request, null, text)).toBeNull();
});
it('requires original transport evidence to match the chosen object', () => {
  expect(
    nativeTextCandidate(
      request,
      canonicalJson(candidate),
      wrap(JSON.stringify({ ...candidate, message: 'replacement' })),
    ),
  ).toBeNull();
});
it.each([
  '不要添加其他文字或修改其他文件',
  '请勿附加其他说明，也不要修改其他文件',
  '不要增加其他内容和改动其它文件',
])('preserves a two-file request with scoped exclusions (%s)', (tail) => {
  expect(
    fileRequirements(
      '请创建 first.md 和 second.md。first.md 的内容是 one，second.md 的内容是 two。' + tail + '。',
    ),
  ).toMatchObject({ paths: ['first.md', 'second.md'], exclusivePaths: true });
});
it.each([
  '只需回答，不要创建 first.md 和 second.md。',
  '不要添加其他文字或修改其他文件。不要创建 note.md。',
  '创建 first.md 是什么意思？',
])('retains explicit negative or discussion scope %s', (text) => {
  expect(fileRequirements(text)).toBeUndefined();
});

const authority = { goal: 'Example', acceptanceCriteria: [], hardConstraints: [] };
it('keeps untagged or misframed reads private without authorizing them', () => {
  const message = '正在读取文件';
  const args = { path: 'source.md', offsetBytes: 0, maxBytes: 1024 };
  const tool = { name: 'workspace.read', arguments: args };
  const broken = JSON.stringify({ message, tool, frontier });
  const misplaced = JSON.stringify({
    version: 1,
    kind: 'progress',
    message,
    'workspace.read': args,
  });
  const call = JSON.stringify({ version: 1, kind: 'tool', message, tool, frontier });
  const leading = '收到。我将先读取文件以满足当前任务和约束。请稍等片刻。';
  const fenced = leading + '\n\n' + wrap(call);
  for (const wire of [broken, wrap(broken), misplaced, fenced]) {
    expect(inspectTextToolEnvelope(wire)?.kind).toBe('malformed');
    expect(nativeTextCandidate(request, null, wire)).toBeNull();
    for (const n of [1, 3, 90, 1024]) {
      const stream = new AnswerTextStream();
      let text = '';
      for (let i = 0; i < wire.length; i += n) text += stream.push(wire.slice(i, i + n));
      const result = text + stream.finish();
      expect(result).not.toMatch(/source\.md|workspace\.read|frontier|arguments/);
      if (wire === fenced) expect(result.trim()).toBe(leading);
    }
  }
  for (const text of [
    '读取文件示例如下。\n' + wrap(call),
    'Here is an example of a read call.\n' + wrap(call),
    JSON.stringify({ message, tool }),
    JSON.stringify({ example: JSON.parse(broken) }),
  ]) {
    expect(inspectTextToolEnvelope(text)).toBeUndefined();
    const s = new AnswerTextStream();
    expect(s.push(text) + s.finish()).toBe(text);
  }
});
it('holds a truncated input directory echo from its first byte and releases unrelated JSON intact', () => {
  const packet = JSON.stringify({
    agentMd: {
      directory: [{ id: 'test', origin: 'builtin', title: 'Guidance' }],
      referenceCount: 1,
    },
    availableToolCallSchema: { format: 'arguments-v1', signatures: { test: '{}' } },
    deliveryProgress: { targets: [] },
  });
  const cut = packet.slice(0, -14);
  const doc = JSON.stringify({ agentMd: { directory: [] }, title: 'Notes' });
  for (const [wire, expected] of [
    [packet, ''],
    [wrap(packet), ''],
    [cut, ''],
    ['\x60\x60\x60json\n' + cut, ''],
    [doc, doc],
    [wrap(doc), wrap(doc)],
    [packet + ' more', packet + ' more'],
    ['Example\n' + packet, 'Example\n' + packet],
  ] as const) {
    for (const size of [1, 6, 4096]) {
      const stream = new AnswerTextStream();
      let result = '';
      for (let offset = 0; offset < wire.length; offset += size)
        result += stream.push(wire.slice(offset, offset + size));
      expect(result + stream.finish()).toBe(expected);
    }
  }
  expect(nativeTextCandidate(request, canonicalJson(JSON.parse(packet)), packet)).toBeNull();
  const nativeStream = new AnswerTextStream(false, true);
  expect(nativeStream.push(packet) + nativeStream.finish()).toBe(packet);
});
const echo = JSON.stringify({
  proposal: { rootAuthority: authority, activeUser: authority, deliverables: [] },
});
it.each([
  { ...candidate, kind: 'proposal', frontier: { ...frontier, rootAuthority: authority } },
  { ...candidate, kind: 'answer', frontier: {} },
  { ...candidate, kind: 'final' },
])(
  'keeps malformed public replies out of tool dispatch and streams only their message (%#)',
  (value) => {
    const raw = JSON.stringify(value);
    for (const text of [raw, wrap(raw)]) {
      for (const step of [1, 3, 7, 72, 4096]) {
        const stream = new AnswerTextStream();
        let result = '';
        for (let i = 0; i < text.length; i += step) result += stream.push(text.slice(i, i + step));
        expect(result + stream.finish()).toBe(value.message);
      }
      expect(nativeTextCandidate(request, null, text)).toBeNull();
    }
  },
);
it('withholds a whole echoed task packet and keeps ordinary examples intact', () => {
  for (const [text, expected] of [
    [echo, ''],
    [wrap(echo), ''],
    [echo + ' more', echo + ' more'],
    ['Example:\n' + echo, 'Example:\n' + echo],
    ['{"proposal":"A"}', '{"proposal":"A"}'],
    ['{"version":1,"kind":"final","message":"A"}', '{"version":1,"kind":"final","message":"A"}'],
  ] as const) {
    for (const size of [1, 5, 1024]) {
      const stream = new AnswerTextStream();
      let visible = '';
      for (let i = 0; i < text.length; i += size) visible += stream.push(text.slice(i, i + size));
      expect(visible + stream.finish()).toBe(expected);
    }
  }
  expect(nativeTextCandidate(request, canonicalJson(JSON.parse(echo)), echo)).toBeNull();
  const nativeStream = new AnswerTextStream(false, true);
  expect(nativeStream.push(echo) + nativeStream.finish()).toBe(echo);
});
