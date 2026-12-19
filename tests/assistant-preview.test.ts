import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_PREVIEW_MAX_BYTES,
  ReadAssistantPreviewSchema,
} from '../packages/contracts/src/assistant-preview.js';
import type { UserTurnRecord } from '../packages/contracts/src/user-task.js';
import { AnswerTextStream } from '../packages/contracts/src/answer-text-stream.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import {
  keyedTranscriptEntries,
  type TranscriptEntry,
} from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';
import {
  observeExecutionTurn,
  readExecutionPreview,
} from '../packages/control/src/execution-abort.js';

describe('live assistant preview', () => {
  const turn: UserTurnRecord = {
    id: 'turn',
    taskId: 'task',
    runId: 'root-run',
    ordinal: 1,
    turnKey: 'turn-1',
    inputVersion: 1,
    contractVersion: 1,
    operationId: 'first',
    status: 'ADMITTED',
    contextArtifactHash: 'a'.repeat(64),
    requestArtifactHash: 'b'.repeat(64),
    responseArtifactHash: null,
    proposalKind: null,
  };

  it.each(['legacyDialogueReportWorkUnitId', 'dialogueReportWorkUnitId'] as const)(
    'keeps %s out of the answer preview across cancellation and resume',
    (reportKey) => {
      const reader = { taskId: turn.taskId, runId: turn.runId };
      const handle = { controller: new AbortController(), runId: turn.runId };
      const observe = observeExecutionTurn(handle);
      const direct = observe(turn)!;
      direct({ type: 'text', delta: '这是普通回复。' }, 1);
      expect(readExecutionPreview(handle, reader)?.text).toBe('这是普通回复。');
      observe(null, undefined, turn.operationId);
      const report = { ...turn, operationId: 'report', [reportKey]: 'work-unit' };
      const draft = observe(report)!;
      const chunks = [
        '尚未核实的草稿。',
        '{"dialogueUse":{"reportRef":"R-1234567890ab"},',
        '"message":"尚未交付"}',
      ];
      for (const [index, delta] of chunks.entries()) {
        draft({ type: 'text', delta }, index + 1);
        expect(readExecutionPreview(handle, reader)).toBeNull();
      }
      handle.controller.abort();
      const resumed = { controller: new AbortController(), runId: turn.runId };
      const resume = observeExecutionTurn(resumed);
      const replay = resume(report)!;
      draft({ type: 'text', delta: '取消后的旧事件。' }, 4);
      replay({ type: 'text', delta: chunks.join('') }, 1);
      expect(readExecutionPreview(handle, reader)).toBeNull();
      expect(
        readExecutionPreview(resumed, { ...reader, operationId: 'first', afterSequence: 1 }),
      ).toBeNull();
      resume(null, undefined, report.operationId);
      resume({ ...turn, operationId: 'next' })!({ type: 'text', delta: '新回复。' }, 1);
      expect(readExecutionPreview(resumed, reader)?.text).toBe('新回复。');
    },
  );
  it('keeps distinct historical messages from one operation and preserves the single preview row on commit', () => {
    const live = {
      operationId: 'op',
      nextSequence: 3,
      text: 'text',
      reset: false,
      truncated: false,
    };
    const stored = (id: string, sequence: number): TranscriptEntry => ({
      id,
      sequence,
      operationId: 'op',
      taskId: 'task',
      turnId: 'turn',
      role: 'assistant',
      inputVersion: 1,
      contractVersion: 1,
      kind: 'progress',
      artifactHash: 'a'.repeat(64),
      excerpt: id,
      truncated: false,
      historical: true,
      modelSource: null,
    });
    const first = stored('first', 1),
      second = stored('second', 2);
    expect(keyedTranscriptEntries([live])[0]!.key).toBe(keyedTranscriptEntries([first])[0]!.key);
    expect(keyedTranscriptEntries([first, second]).map((row) => row.key)).toEqual([
      'message:first',
      'message:second',
    ]);
  });
  it('exposes only new text for a matching operation and resets on a different operation or unusable cursor', () => {
    const preview = new AssistantPreview('current');
    preview.observe({ type: 'text', delta: ' \n' }, 2);
    expect(preview.read({})).toBeNull();
    preview.observe({ type: 'text', delta: 'First part' }, 4);
    expect(preview.read({})).toEqual({
      operationId: 'current',
      fromSequence: 0,
      nextSequence: 4,
      text: ' \nFirst part',
      reset: true,
      truncated: false,
    });
    preview.observe({ type: 'text', delta: ' and second part.' }, 7);
    expect(preview.read({ operationId: 'current', afterSequence: 4 })).toMatchObject({
      nextSequence: 7,
      text: ' and second part.',
      reset: false,
    });
    expect(preview.read({ operationId: 'current', afterSequence: 7 })?.text).toBe('');
    for (const cursor of [
      { operationId: 'previous', afterSequence: 7 },
      { operationId: 'current', afterSequence: 80 },
    ]) {
      expect(preview.read(cursor)).toMatchObject({
        reset: true,
        text: ' \nFirst part and second part.',
      });
    }
  });

  it.each([
    '\x60\x60\x60js\n',
    '~~~',
    '[1,2]',
    '{x + y}',
    '{"temperature":4}',
    '{"kind":"tool","title":"示例"}',
    '{"kind":"tool","version":1,"title":"示例"}',
    '{"kind":"tool","version":1,"message":"普通字段","tool":"hammer"}',
    '文字中的 {"kind":"candidate"}',
    '两位助手分别判断后，建议',
  ])('streams public Markdown and quoted text verbatim: %s', (text) => {
    const preview = new AssistantPreview('plain');
    preview.observe({ type: 'native', provider: 'anthropic', raw: { thinking: 'private' } }, 1);
    expect(preview.read({})).toBeNull();
    for (const [index, delta] of [...text].entries()) {
      preview.observe({ type: 'text', delta }, index + 2);
      expect(preview.read({})?.preparingTools).toBeUndefined();
    }
    expect(preview.read({})?.text).toBe(text);
  });

  it.each([true, false])(
    'streams only the top-level message for either field order (%s)',
    (kindFirst) => {
      const preview = new AssistantPreview('envelope');
      const header = '{"frontier":{"message":"hidden","kind":"candidate"},';
      const fields = kindFirst ? '"kind":"candidate","message":"' : '"message":"';
      const tail = kindFirst ? '"}' : '","kind":"candidate"}';
      let sequence = 1;
      for (const delta of header + fields + '第\\u4e00行\\n\\"好\\"🙂')
        preview.observe({ type: 'text', delta }, sequence++);
      expect(preview.read({})?.text).toBe(kindFirst ? '第一行\n"好"🙂' : undefined);
      for (const delta of tail) preview.observe({ type: 'text', delta }, sequence++);
      expect(preview.read({})?.text).toBe('第一行\n"好"🙂');
    },
  );

  it('keeps public commentary beside a pending tool and never projects its arguments as text', () => {
    const preview = new AssistantPreview('tool');
    preview.observe({ type: 'text', delta: 'Let me check.' }, 2);
    preview.observe(
      {
        type: 'tool',
        id: 'call',
        name: 'project.read',
        arguments: '{}',
        complete: false,
        native: {},
      },
      4,
    );
    preview.observe({ type: 'text', delta: 'Tool continuation' }, 6);
    expect(preview.read({})).toMatchObject({
      text: 'Let me check.Tool continuation',
      preparingTools: 1,
    });
    expect(preview.read({ operationId: 'tool', afterSequence: 2 })).toMatchObject({
      text: 'Tool continuation',
      reset: false,
      preparingTools: 1,
    });

    const cancelled = new AssistantPreview('cancelled');
    cancelled.observe({ type: 'text', delta: 'Incomplete reply' }, 2);
    cancelled.observe({ type: 'finish', reason: 'cancelled', nativeReason: null, usage: null }, 4);
    expect(cancelled.read({})).toBeNull();
  });

  it('projects a split fenced legacy tool as preparation and preserves unrelated fenced examples', () => {
    const body = JSON.stringify({
      toolCall: { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } },
      version: 1,
      kind: 'tool',
      message: '检查目录',
      frontier: { summary: '', nextSteps: [], unresolved: [] },
    });
    const preview = new AssistantPreview('list');
    let sequence = 0;
    const fence = '`'.repeat(3);
    for (const c of fence + 'json\r\n' + body + '\r\n' + fence) {
      preview.observe({ type: 'text', delta: c }, ++sequence);
      expect(preview.read({})?.text ?? '').toBe('');
    }
    expect(preview.read({})).toMatchObject({ preparingTools: 1, text: '' });
    const native = new AssistantPreview('literal', false, true);
    native.observe({ type: 'text', delta: body }, 1);
    expect(native.read({})).toBeNull();
    native.observe({ type: 'finish', reason: 'complete', nativeReason: null, usage: null }, 2);
    expect(native.read({})).toBeNull();
    const quoted = new AssistantPreview('quoted', false, true);
    const code = fence + 'json\n' + body + '\n' + fence;
    quoted.observe({ type: 'text', delta: code }, 1);
    quoted.observe({ type: 'finish', reason: 'complete', nativeReason: null, usage: null }, 2);
    expect(quoted.read({})).toMatchObject({ text: code });
    expect(quoted.read({})).not.toHaveProperty('preparingTools');
    const ordinary = new AnswerTextStream();
    const example = fence + 'json\n{"sample": true}\n' + fence;
    expect([...example].map((c) => ordinary.push(c)).join('') + ordinary.finish()).toBe(example);
  });

  it.each(['complete', 'tool_calls'] as const)(
    'never flashes a native tool payload in a %s stream even when the call event follows the text',
    (reason) => {
      const body = JSON.stringify({
        version: 1,
        kind: 'tool',
        message: '检查目录',
        tool: { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } },
        frontier: { summary: '', nextSteps: [], unresolved: [] },
      });
      const fence = '\x60'.repeat(3);
      for (const text of [body, fence + 'json\n' + body + '\n' + fence]) {
        const preview = new AssistantPreview('real-call', false, true);
        let sequence = 0;
        for (const delta of text) {
          preview.observe({ type: 'text', delta }, ++sequence);
          expect(preview.read({})).toBeNull();
        }
        preview.observe(
          {
            type: 'tool',
            id: 'call',
            name: 'workspace_list',
            arguments: '{}',
            complete: true,
            native: {},
          },
          ++sequence,
        );
        preview.observe({ type: 'finish', reason, nativeReason: null, usage: null }, ++sequence);
        expect(preview.read({})).toMatchObject({ preparingTools: 1, text: '' });
      }
    },
  );

  it('streams a quoted request as public JSON when the native function owns dispatch', () => {
    const quoted = '{"kind":"request_reasoning","message":"示例"}';
    const preview = new AssistantPreview('native-example', true);
    for (const [i, c] of [...quoted].entries()) preview.observe({ type: 'text', delta: c }, i + 1);
    expect(preview.read({})?.text).toBe(quoted);
    const structured = new AnswerTextStream();
    expect(structured.push(quoted) + structured.finish()).toBe('');
  });

  it('freezes visible text and clears preparation on failure, including a tool-only reset', () => {
    const failure = {
      type: 'error' as const,
      error: { code: 'NETWORK' as const, message: 'lost', retryable: true, status: null },
    };
    const tool = {
      type: 'tool' as const,
      id: 'a',
      name: 'workspace.read',
      arguments: '{}',
      complete: false,
      native: {},
    };
    const preview = new AssistantPreview('live');
    preview.observe({ type: 'text', delta: '已收到的文字' }, 1);
    preview.observe(tool, 2);
    preview.observe(failure, 3);
    preview.observe({ ...tool, id: 'late' }, 4);
    preview.observe({ type: 'text', delta: '迟到的文字' }, 5);
    expect(preview.read({})).toMatchObject({ text: '已收到的文字', nextSequence: 3 });
    expect(preview.read({})).not.toHaveProperty('preparingTools');
    const toolOnly = new AssistantPreview('tool-only');
    toolOnly.observe(tool, 1);
    toolOnly.observe(failure, 2);
    expect(toolOnly.read({ operationId: 'tool-only', afterSequence: 1 })).toMatchObject({
      reset: true,
      text: '',
      nextSequence: 2,
    });
  });

  it('preserves a large plain chunk after leading whitespace or a JSON opening brace', () => {
    for (const [prefix, chunk] of [
      ['  \n', 'x'.repeat(80_000)],
      ['{', '"example":"' + 'x'.repeat(80_000) + '"}'],
    ] as const) {
      const answer = new AnswerTextStream();
      expect(answer.push(prefix) + answer.push(chunk) + answer.finish()).toBe(prefix + chunk);
    }
  });

  it('caps the preview in bytes without cutting a Unicode character', () => {
    const preview = new AssistantPreview('large');
    const text = '答'.repeat(Math.floor(ASSISTANT_PREVIEW_MAX_BYTES / 3));
    preview.observe({ type: 'text', delta: text + '🙂剩余' }, 2);
    const page = preview.read({});
    expect(page).toMatchObject({ text, truncated: true });
    expect(Buffer.byteLength(page!.text)).toBeLessThanOrEqual(ASSISTANT_PREVIEW_MAX_BYTES);
    preview.observe({ type: 'text', delta: 'new overflow' }, 4);
    expect(preview.read({ operationId: 'large', afterSequence: 2 })?.text).toBe('');
  });

  it('keeps reads on the current run and drops observations from replaced or stopped handles', () => {
    const handle = { controller: new AbortController(), runId: 'root-run' };
    const onTurn = observeExecutionTurn(handle);
    const reader = ReadAssistantPreviewSchema.parse({ taskId: 'task', runId: 'root-run' });
    const first = onTurn(turn)!;
    first({ type: 'text', delta: 'first reply' }, 2);
    expect(readExecutionPreview(handle, reader)?.text).toBe('first reply');
    expect(readExecutionPreview(handle, { ...reader, runId: 'another-run' })).toBeNull();
    const oldCursor = { ...reader, operationId: 'first', afterSequence: 2 };
    onTurn(null, undefined, 'first');
    expect(readExecutionPreview(handle, oldCursor)).toBeNull();
    const second = onTurn({ ...turn, operationId: 'second' })!;
    expect(readExecutionPreview(handle, oldCursor)).toEqual({
      operationId: 'first',
      fromSequence: 0,
      nextSequence: 2,
      reset: true,
      text: '',
      truncated: false,
    });
    first({ type: 'text', delta: 'late first reply' }, 4);
    expect(readExecutionPreview(handle, reader)).toBeNull();
    second({ type: 'text', delta: 'second reply' }, 2);
    expect(readExecutionPreview(handle, reader)?.text).toBe('second reply');
    handle.controller.abort();
    second({ type: 'text', delta: 'late second reply' }, 4);
    expect(readExecutionPreview(handle, reader)).toBeNull();
  });
});
