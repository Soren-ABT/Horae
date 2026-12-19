import { describe, expect, it } from 'vitest';
import { AnswerTextStream } from '../packages/contracts/src/answer-text-stream.js';
import { inspectTextToolEnvelope } from '../packages/contracts/src/text-tool-envelope.js';
import { nativeTextCandidate } from '../packages/kernel/src/native-text-candidate.js';
import {
  missingNativeCall,
  nativeToolProposal,
} from '../packages/kernel/src/native-tool-proposal.js';
import { collectModelEvidence } from '../packages/providers/src/evidence.js';
import {
  buildNativeConversation,
  completedNativeItems,
} from '../packages/providers/src/native-conversation.js';

const message = '我会先查看 `Keil` 工程中的 {目录}，再整理源文件。🙂';
const frontier = { summary: '查看工程目录。', nextSteps: [], unresolved: [] };
const list = { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } };
const proposal = { version: 1, kind: 'tool', message, frontier, tool: list };
const wire = JSON.stringify(proposal);
const escapedWire = wire.replaceAll('"tool"', '"\\u0074ool"');
const legacy = JSON.stringify({ version: 1, kind: 'tool', message, frontier, toolCall: list });
const prefix = message + '\n\n';
const request = { prompt: '整理当前工程', maxOutputTokens: 1024 };
const nativeRequest = buildNativeConversation({
  ...request,
  provider: 'anthropic',
  instructions: '',
  exchanges: [],
  tools: [],
});
const fence = (value: string) => ['```json', value, '```'].join('\n');
const framed = (raw: unknown) => ({ type: 'native', provider: 'anthropic', raw });
const narration =
  '我会先核对几篇经典论文的正式出处，然后撰写可直接编译的 LaTeX 综述，避免沿用此前未获结果的 arXiv 检索假设。';
const search = JSON.stringify(
  {
    version: 1,
    kind: 'tool',
    message: narration.replace('我会先', '我先'),
    tool: { name: 'net.search', arguments: { query: 'LeNet AlexNet VGG ResNet', limit: 5 } },
    frontier: { summary: '未发现现有综述', nextSteps: ['写入独立文件'], unresolved: [] },
  },
  null,
  2,
);

describe('tool proposal following its own public message', () => {
  it('keeps a truncated protocol suffix private even with a trailing version or kind', () => {
    const reordered = JSON.stringify({ kind: 'tool', message, tool: list, frontier, version: 1 });
    const lateKind = JSON.stringify({ message, version: 1, frontier, tool: list, kind: 'tool' });
    for (const partial of [
      reordered.slice(0, -1),
      reordered.slice(0, -1) + '  ',
      reordered.slice(0, reordered.indexOf('"version"')),
      lateKind.slice(0, lateKind.indexOf('"kind"')),
      wire.slice(0, wire.indexOf('"nextSteps"')),
    ]) {
      for (const prose of ['', prefix]) {
        const text = prose + partial;
        expect(inspectTextToolEnvelope(text)).toMatchObject({ kind: 'malformed' });
        expect(nativeTextCandidate(request, null, text)).toBeNull();
        for (const width of [1, 19, text.length]) {
          const stream = new AnswerTextStream();
          let visible = '';
          for (let i = 0; i < text.length; i += width) {
            visible += stream.push(text.slice(i, i + width));
            expect(prose.startsWith(visible)).toBe(true);
          }
          expect(visible + stream.finish()).toBe(prose);
        }
      }
    }
  });

  it('restores ordinary examples when the final member is cut short', () => {
    for (const raw of [
      '{"kind":"tool","display":"hammer","version":1',
      '{"message":"example","tool":"hammer","version":1',
      '{"kind":"tool","message":"example","tool":{"name":"paint"},"version":10',
    ]) {
      const answer = new AnswerTextStream();
      expect(answer.push(raw) + answer.finish()).toBe(raw);
    }
  });

  it('does not give canonical JSON authority over the escaped or ambiguous wire reply', () => {
    expect(JSON.parse(escapedWire)).toEqual(proposal);
    expect(nativeTextCandidate(nativeRequest, wire, escapedWire)).toBeNull();
    expect(JSON.parse(nativeTextCandidate(request, wire, escapedWire)!)).toEqual(proposal);
    const ambiguous = escapedWire.replace('"limit":100', '"limit":1,"limit":100');
    expect(nativeTextCandidate(request, wire, ambiguous)).toBeNull();
    for (const text of [escapedWire, ambiguous, escapedWire.slice(0, -2)]) {
      expect(inspectTextToolEnvelope(text)).toBeDefined();
      const answer = new AnswerTextStream();
      expect([...(prefix + text)].map((c) => answer.push(c)).join('') + answer.finish()).toBe(
        prefix,
      );
    }
  });

  it('rejects conflicting root discriminators even when the final kind is no longer a tool', () => {
    const changed = wire.replace('"kind":"tool"', '"kind":"tool","k\\u0069nd":"candidate"');
    const canonical = JSON.stringify(JSON.parse(changed));
    expect(inspectTextToolEnvelope(changed)).toMatchObject({ kind: 'malformed' });
    expect(nativeTextCandidate(request, canonical, changed)).toBeNull();
    const duplicated = JSON.stringify({ version: 1, kind: 'candidate', message, frontier }).replace(
      '"kind":',
      '"kind":"cluster","kind":',
    );
    expect(
      nativeTextCandidate(request, JSON.stringify(JSON.parse(duplicated)), duplicated),
    ).toBeNull();
  });

  it.each([wire, fence(wire), escapedWire, wire.slice(0, -2)])(
    'never projects an internal text copy into the public message of a real native call',
    (text) => {
      const result = nativeToolProposal(
        {
          version: 1,
          provider: 'anthropic',
          items: [{ type: 'text', text }],
          calls: [
            {
              id: 'issued',
              providerId: 'issued',
              name: 'workspace_list',
              arguments: { cursor: 0, limit: 1 },
            },
          ],
        },
        undefined,
        false,
        ['workspace.list'],
      );
      expect(result).toMatchObject({
        kind: 'tool',
        tool: { name: 'workspace.list', arguments: { cursor: 0, limit: 1 } },
      });
      expect(result?.message).not.toContain('arguments');
    },
  );

  it.each(['candidate', 'review', 'progress', 'needs_input'])(
    'retains ordinary JSON with a %s field value and no proposal metadata',
    (kind) => {
      for (const text of [
        JSON.stringify({ kind, message, score: 10 }),
        JSON.stringify({ message, kind }),
      ]) {
        for (const size of [1, 9, text.length]) {
          const answer = new AnswerTextStream();
          let visible = '';
          for (let i = 0; i < text.length; i += size)
            visible += answer.push(text.slice(i, i + size));
          expect(visible + answer.finish()).toBe(text);
        }
      }
    },
  );

  it('keeps malformed tool arguments hidden even when an extra field comes first', () => {
    const raw = JSON.stringify({ unexpected: true, ...proposal });
    expect(nativeTextCandidate(request, raw)).toBeNull();
    const answer = new AnswerTextStream();
    expect([...raw].map((c) => answer.push(c)).join('') + answer.finish()).toBe('');
  });

  it('preserves independent cluster and recall examples with no work proposal metadata', () => {
    for (const text of ['{"kind":"cluster","name":"database"}', '{"kind":"recall","score":0.7}']) {
      const answer = new AnswerTextStream();
      expect(answer.push(text) + answer.finish()).toBe(text);
    }
  });

  it('recovers the terminal Anthropic text-only turn through the normal schema and preserves its evidence', async () => {
    const events = [
      { type: 'message_start', message: { content: [], usage: { input_tokens: 11 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      ...[message, '\n\n', wire.slice(0, 21), wire.slice(21)].map((text) => ({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 73 } },
      { type: 'message_stop' },
    ].map(framed);
    const evidence = await collectModelEvidence('anthropic', events, undefined, true);
    expect(evidence).toMatchObject({
      terminal: true,
      reason: 'complete',
      hasErrors: false,
      candidateJson: null,
      candidateText: prefix + wire,
      nativeUsage: { input_tokens: 11, output_tokens: 73 },
    });
    expect(
      JSON.parse(nativeTextCandidate(request, evidence.candidateJson, evidence.candidateText)!),
    ).toEqual(proposal);

    expect(
      nativeTextCandidate(nativeRequest, evidence.candidateJson, evidence.candidateText),
    ).toBeNull();
    const onlyText = completedNativeItems('anthropic', events);
    expect(onlyText.calls).toEqual([]);
    expect(missingNativeCall(onlyText, evidence.reason, evidence.candidateText)).toBe(true);
    expect(missingNativeCall(onlyText, 'complete', wire)).toBe(true);
    expect(missingNativeCall(onlyText, 'complete', fence(wire))).toBe(false);
    expect(nativeToolProposal(onlyText)).toBeNull();
    const actual = {
      ...onlyText,
      calls: [
        {
          id: 'issued',
          providerId: 'issued',
          name: 'workspace_list',
          arguments: { cursor: 0, limit: 1 },
        },
      ],
    };
    expect(missingNativeCall(actual, 'tool_calls', evidence.candidateText)).toBe(false);
    expect(nativeToolProposal(actual, undefined, false, ['workspace.list'])).toMatchObject({
      message,
      tool: { name: 'workspace.list', arguments: { cursor: 0, limit: 1 } },
    });
  });

  it.each([wire, legacy, fence(wire), fence(legacy).replaceAll('\n', '\r\n')])(
    'streams narration once and withholds the internal suffix independently of chunk boundaries',
    (suffix) => {
      for (const size of [1, 2, 17, 128, 4096]) {
        for (const native of [true, false]) {
          const answer = new AnswerTextStream(false, native);
          expect(answer.push(message)).toBe(message);
          const rest = '\n\n' + suffix;
          let visible = message;
          for (let index = 0; index < rest.length; index += size) {
            visible += answer.push(rest.slice(index, index + size));
            expect(visible.trimEnd()).toBe(message);
          }
          expect(visible + answer.finish()).toBe(prefix);
          expect(answer.preparingTool).toBe(!native);
        }
      }
      expect(JSON.parse(nativeTextCandidate(request, null, prefix + suffix)!)).toEqual(proposal);
    },
  );

  it.each([
    ['near repetition', narration + '\n\n', search],
    ['adjacent proposals', prefix, wire + search],
    ['proposals joined by prose with no opening narration', '', wire + narration + search],
    ['two proposals joined by prose without newlines', prefix, wire + narration + search],
    ['two proposals and an interlude', prefix, wire + '\n\n' + narration + '\n\n' + search],
    [
      'a second proposal cut off before its tool key',
      prefix,
      wire + '\n' + narration + '\n' + search.slice(0, search.indexOf('"tool":')),
    ],
    [
      'a second proposal cut off in its arguments',
      prefix,
      legacy + '\r\n' + narration + '\r\n' + search.slice(0, search.indexOf('"query"')),
    ],
  ])('withholds %s without turning text into an executable action', (_case, visible, suffix) => {
    const raw = visible + suffix;
    expect(inspectTextToolEnvelope(raw)).toEqual({
      kind: 'malformed',
      commentary: visible.trim(),
      ambiguous: true,
    });
    // Even an independently valid extracted object must not override the original reply.
    expect(nativeTextCandidate(request, null, search)).not.toBeNull();
    for (const candidate of [null, search, wire]) {
      expect(nativeTextCandidate(request, candidate, raw)).toBeNull();
      expect(nativeTextCandidate(nativeRequest, candidate, raw)).toBeNull();
    }
    // Native transports reserve root JSON for quoted content. Only the
    // text-proposal transport interprets a root object as a potential action.
    for (const native of visible ? [true, false] : [false]) {
      for (const size of [1, 7, 64, raw.length]) {
        const answer = new AnswerTextStream(false, native);
        let streamed = '';
        for (let offset = 0; offset < raw.length; offset += size) {
          streamed += answer.push(raw.slice(offset, offset + size));
          expect(streamed).toBe(visible.slice(0, offset + size));
        }
        expect(streamed + answer.finish()).toBe(visible);
      }
    }
  });

  it.each([
    ['object', JSON.stringify({ example: JSON.parse(search) })],
    ['array', JSON.stringify([JSON.parse(search)], null, 2)],
  ])('does not count a nested example in a trailing %s as a second proposal', (_shape, example) => {
    for (const intro of ['', prefix]) {
      const text = intro + wire + '这个例子可以保存在以下结构中。' + example;
      expect(inspectTextToolEnvelope(text)).toBeUndefined();
      expect(nativeTextCandidate(request, null, text)).toBeNull();
      for (const native of [true, false]) {
        const answer = new AnswerTextStream(false, native);
        expect([...text].map((c) => answer.push(c)).join('') + answer.finish()).toBe(text);
      }
    }
  });

  it('preserves ordinary code, nested JSON, separately introduced examples and trailing explanations verbatim', () => {
    for (const text of [
      '示例如下。\n' + fence(wire),
      '示例如下。\n' + wire,
      narration + '\n' + fence(search),
      '两个独立的示例如下。\n' + wire + '\n' + search,
      prefix + wire + '\n其含义如下。',
      prefix + fence(wire) + '\n其含义如下。',
      prefix + '{"kind":"tool","title":"hammer"}',
      prefix + JSON.stringify({ example: proposal }),
      prefix + JSON.stringify([proposal], null, 2),
      prefix + ['```js', 'const sample = ' + wire, '```'].join('\n'),
      message + ' ' + wire,
    ]) {
      expect(inspectTextToolEnvelope(text)).toBeUndefined();
      expect(nativeTextCandidate(request, null, text)).toBeNull();
      const answer = new AnswerTextStream();
      expect([...text].map((c) => answer.push(c)).join('') + answer.finish()).toBe(text);
      expect(answer.preparingTool).toBe(false);
    }
  });

  it('rejects ambiguous or damaged internal suffixes without rendering their arguments', () => {
    for (const suffix of [
      wire.slice(0, -2),
      fence(wire.slice(0, -2)),
      '```json\n' + wire,
      '```json\n' + wire + '\n``',
      wire.replace('"limit":100', '"limit":3,"li\\u006dit":100'),
      JSON.stringify({ ...proposal, toolCall: list }),
      JSON.stringify({ ...proposal, extraKey: true }),
      JSON.stringify({ ...proposal, toolBatch: [{ name: 'wrong', arguments: {} }] }),
    ]) {
      const raw = prefix + suffix;
      expect(inspectTextToolEnvelope(raw)?.commentary).toBe(message);
      expect(nativeTextCandidate(request, null, raw)).toBeNull();
      const answer = new AnswerTextStream();
      expect(answer.push(raw) + answer.finish()).toBe(prefix);
    }
  });

  it('examines original provider text before canonical JSON can collapse conflicting arguments', () => {
    const repeated = wire.replace('"limit":100', '"limit":1,"limit":100');
    expect(JSON.stringify(JSON.parse(repeated))).toBe(wire);
    expect(nativeTextCandidate(request, wire, repeated)).toBeNull();
    expect(inspectTextToolEnvelope(repeated)).toMatchObject({ kind: 'malformed' });
  });

  it('shows only available public prose when interrupted inside a tool argument', () => {
    const partial = prefix + legacy.slice(0, legacy.indexOf('"cursor"'));
    const answer = new AnswerTextStream();
    expect(answer.push(partial)).toBe(prefix);
    expect(nativeTextCandidate(request, null, partial)).toBeNull();
  });
});
