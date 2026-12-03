import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_PREVIEW_MAX_BYTES,
  ReadAssistantPreviewSchema,
} from '../packages/contracts/src/assistant-preview.js';
import type { UserTurnRecord } from '../packages/contracts/src/user-task.js';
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

  it('withholds raw provider traffic and ambiguous structured continuations', () => {
    const preview = new AssistantPreview('plain');
    preview.observe({ type: 'native', provider: 'anthropic', raw: { thinking: 'private' } }, 2);
    expect(preview.read({})).toBeNull();
    preview.observe({ type: 'text', delta: 'Visible lead-in. ' }, 3);
    preview.observe({ type: 'text', delta: '{ "kind": "progress"' }, 5);
    preview.observe({ type: 'text', delta: ', "message": "private envelope" }' }, 6);
    expect(preview.read({})).toMatchObject({ text: 'Visible lead-in. ', truncated: true });

    for (const first of [' {', '\n[', ' \x60', '~~~']) {
      const structured = new AssistantPreview('structured');
      structured.observe({ type: 'text', delta: first }, 2);
      structured.observe({ type: 'text', delta: 'structured answer' }, 4);
      expect(structured.read({})).toBeNull();
    }
  });

  it('clears a visible prefix as soon as a tool or unsuccessful terminal arrives', () => {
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
    expect(preview.read({})).toBeNull();
    expect(preview.read({ operationId: 'tool', afterSequence: 2 })).toMatchObject({
      text: '',
      reset: true,
    });

    const cancelled = new AssistantPreview('cancelled');
    cancelled.observe({ type: 'text', delta: 'Incomplete reply' }, 2);
    cancelled.observe({ type: 'finish', reason: 'cancelled', nativeReason: null, usage: null }, 4);
    expect(cancelled.read({})).toBeNull();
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
