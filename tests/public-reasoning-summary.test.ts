import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ASSISTANT_PREVIEW_MAX_BYTES,
  ReadAssistantPreviewSchema,
  assistantPreviewAdvanced,
  clearsAssistantPreview,
  type AssistantPreviewPage,
} from '../packages/contracts/src/assistant-preview.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import {
  observeExecutionTurn,
  readExecutionPreview,
} from '../packages/control/src/execution-abort.js';
import { PreviewReaders } from '../packages/control/src/preview-readers.js';
import {
  MAX_PUBLIC_REASONING_UNITS,
  PublicReasoningSummary,
  settledReasoningSummary,
  settledReasoningSummaryDetails,
} from '../packages/providers/src/public-reasoning-summary.js';
import { createAdapter } from '../packages/providers/src/adapter.js';
import type { ProviderEvent, StopReason } from '../packages/providers/src/types.js';
import {
  mergeAssistantPreview,
  previewNeedsBaseline,
} from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';

const desktop = { includeReasoningSummary: true } as const;
function after(page: AssistantPreviewPage) {
  return { ...desktop, operationId: page.operationId, afterSequence: page.nextSequence };
}
function native(raw: unknown): ProviderEvent {
  return { type: 'native', provider: 'openai', raw };
}
function delta(text: string, part = 0, output = 0) {
  return native({
    type: 'response.reasoning_summary_text.delta',
    summary_index: part,
    output_index: output,
    delta: text,
  });
}
function completed(...output: unknown[]) {
  return native({ type: 'response.completed', response: { output } });
}
function published(...texts: string[]) {
  return { type: 'reasoning', summary: texts.map((text) => ({ type: 'summary_text', text })) };
}
function finish(reason: StopReason): ProviderEvent {
  return { type: 'finish', reason, nativeReason: null, usage: null };
}

describe('provider-published reasoning summaries', () => {
  it('reads only explicitly published OpenAI summary parts and never projects continuation data', () => {
    const hidden = 'PRIVATE_MARKER';
    const privateEvents: unknown[] = [
      null,
      native(null),
      native({ type: 'response.reasoning_text.delta', delta: hidden }),
      native({ type: 'response.reasoning_text.done', text: hidden }),
      native({
        type: 'response.reasoning_summary_part.done',
        part: { type: 'reasoning_text', text: hidden },
      }),
      native({
        type: 'response.reasoning_summary_part.added',
        part: { type: 'text', text: hidden },
      }),
      native({ type: 'response.reasoning_summary_text.done', text: { text: hidden } }),
      native({
        type: 'response.output_item.done',
        item: { ...published(hidden), type: 'message' },
      }),
      native({
        type: 'response.output_item.done',
        item: { type: 'reasoning', content: published(hidden).summary },
      }),
      native({ type: 'response.output_text.delta', delta: hidden }),
      native({ type: 'response.reasoning_summary_text.delta', delta: { text: hidden } }),
      native({ reasoning_content: hidden, thinking: hidden, signature: hidden }),
      { ...delta(hidden), provider: 'anthropic' },
      { ...completed(published(hidden)), provider: 'google' },
      { ...delta(hidden), type: 'text' },
      completed(
        null,
        { ...published(hidden), type: 'message' },
        {
          type: 'reasoning',
          encrypted_content: hidden,
          content: [{ type: 'reasoning_text', text: hidden }],
          summary: [
            null,
            hidden,
            { type: 'reasoning_text', text: hidden },
            { type: 'summary_text', text: [hidden] },
          ],
        },
      ),
    ];
    expect(settledReasoningSummary(privateEvents)).toBeUndefined();
    expect(
      settledReasoningSummary([
        ...privateEvents,
        completed({
          ...published('查阅项目文档'),
          reasoning_content: hidden,
          encrypted_content: hidden,
          signature: hidden,
        }),
      ]),
    ).toBe('查阅项目文档');
  });

  it('joins deltas within a paragraph and separates summary parts and output items', () => {
    const events = [
      delta('查阅'),
      delta('文档'),
      delta('', 1),
      delta('核对配置', 1),
      delta('验证', 1, 2),
    ];
    expect(settledReasoningSummary(events)).toBe('查阅文档\n\n核对配置\n\n验证');
    const final = completed(
      published('正式摘要', '核对完成'),
      { type: 'message', text: '答案' },
      published('已验证'),
    );
    expect(settledReasoningSummary([...events, final, final])).toBe(
      '正式摘要\n\n核对完成\n\n已验证',
    );
    expect(settledReasoningSummary([...events, completed({ type: 'message' })])).toBe(
      '查阅文档\n\n核对配置\n\n验证',
    );
  });

  it('ignores a blank final snapshot in the same way as an empty one', () => {
    const preview = new AssistantPreview('op');
    preview.observe(delta('有效摘要'), 1);
    const first = preview.read(desktop)!;
    preview.observe(completed(published('  \n ')), 2);
    expect(preview.read(after(first))?.reasoningSummary).toBe('有效摘要');
    expect(settledReasoningSummary([delta('有效摘要'), completed(published('  \n '))])).toBe(
      '有效摘要',
    );
  });

  it('never publishes half of a surrogate pair between two deltas', () => {
    const summary = new PublicReasoningSummary();
    summary.observe(delta('状态 \uD83D'));
    expect(summary.value).toBe('状态');
    summary.observe(delta('\uDE42'));
    expect(summary.value).toBe('状态 🙂');
  });

  it('projects long summaries through Chat Completions without exposing native continuation text', async () => {
    const first = '公开摘要。'.repeat(1400);
    const chunks = [
      { reasoning_content: 'PRIVATE', thinking: 'PRIVATE' },
      { reasoning_summary: first },
      { reasoning_summary: '最后一行。', reasoning_content: 'PRIVATE' },
      { content: '正文' },
    ].map((delta, i) => ({
      model: 'gateway-model',
      choices: [{ index: 0, delta, finish_reason: i === 3 ? 'stop' : null }],
    }));
    const adapter = createAdapter(
      {
        id: 'fixture',
        label: 'test',
        model: 'gateway-model',
        revision: 1,
        provider: 'openai',
        backend: { kind: 'openai-chat' },
        baseUrl: 'https://gateway.example/v1',
        endpointProfile: 'custom-https',
      },
      {
        apiKey: 'fixture',
        fetch: async () =>
          new Response(chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join(''), {
            headers: { 'content-type': 'text/event-stream' },
          }),
      },
    );
    const events = await Array.fromAsync(
      adapter.stream({ prompt: 'Hello', maxOutputTokens: 8192 }),
    );
    const live = new PublicReasoningSummary();
    for (const event of events) live.observe(event);
    expect(events.at(-1)).toMatchObject({ type: 'finish', reason: 'complete' });
    expect(live.value).toEqual(first + '最后一行。');
    expect(settledReasoningSummaryDetails(events)).toEqual({ reasoningSummary: live.value });
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => e.delta)
        .join(''),
    ).toEqual('正文');
  });

  it('orders interleaved outputs, parts and late numbered deltas, keeping genuine repeated words', () => {
    const summary = new PublicReasoningSummary();
    const numbered = (sequence_number: number, delta: string) =>
      native({ type: 'response.reasoning_summary_text.delta', sequence_number, delta });
    summary.observe(delta('末尾', 0, 1));
    summary.observe(delta('下一', 1));
    summary.observe(numbered(7, '检查'));
    expect(summary.observe(numbered(7, '检查'))).toBe(false);
    summary.observe(numbered(6, '开始'));
    expect(summary.value).toBe('开始检查\n\n下一\n\n末尾');
    summary.observe(numbered(8, '检查'));
    summary.observe(delta('步', 1));
    summary.observe(delta('。', 0, 1));
    expect(summary.value).toBe('开始检查检查\n\n下一步\n\n末尾。');
  });

  it('uses provider-published terminal snapshots by part and whole response without duplicate text', () => {
    const summary = new PublicReasoningSummary();
    const send = (type: string, fields: Record<string, unknown>) =>
      summary.observe(native({ type: 'response.' + type, ...fields }));
    const part = { type: 'summary_text', text: '两次核对' };
    expect(send('reasoning_summary_part.added', { part })).toBe(true);
    expect(send('reasoning_summary_part.added', { part })).toBe(false);
    expect(send('reasoning_summary_text.done', { text: '两次核对，均有效。' })).toBe(true);
    expect(send('reasoning_summary_text.done', { text: '两次核对，均有效。' })).toBe(false);
    expect(
      send('reasoning_summary_part.done', { part: { ...part, text: '两次核对后，已确认。' } }),
    ).toBe(true);
    expect(send('reasoning_summary_text.done', { text: '迟到的旧快照' })).toBe(false);
    expect(summary.observe(delta('迟到的文本'))).toBe(false);
    expect(send('reasoning_summary_part.done', { summary_index: 1, part })).toBe(true);
    expect(send('reasoning_summary_text.done', { output_index: 1, text: '第三段' })).toBe(true);
    expect(summary.value).toBe('两次核对后，已确认。\n\n两次核对\n\n第三段');
    expect(send('output_item.done', { output_index: 1, item: published('第三段定稿') })).toBe(true);
    expect(summary.value).toBe('两次核对后，已确认。\n\n两次核对\n\n第三段定稿');
    expect(summary.observe(completed(published('完整定稿')))).toBe(true);
    expect(summary.observe(completed(published('完整定稿')))).toBe(false);
    expect(summary.observe(delta('迟到的文本'))).toBe(false);
    expect(summary.value).toBe('完整定稿');
  });

  it('retires removed parts only in the corrected output and ignores stale numbered snapshots', () => {
    const summary = new PublicReasoningSummary();
    const item = (sequence_number: number, ...texts: string[]) =>
      native({
        type: 'response.output_item.done',
        sequence_number,
        output_index: 1,
        item: published(...texts),
      });
    summary.observe(delta('保留第一组'));
    summary.observe(delta('第二组初稿', 0, 1));
    summary.observe(delta('待删除的段落', 1, 1));
    summary.observe(item(12, '第二组定稿'));
    expect(summary.observe(item(11, '旧稿', '不应重新出现'))).toBe(false);
    expect(summary.observe(delta('已删除的段落', 1, 1))).toBe(false);
    summary.observe(item(13, '修订稿'));
    summary.observe(completed({ type: 'message' }));
    expect(summary.observe(delta('晚到的增量'))).toBe(false);
    expect(summary.value).toBe('保留第一组\n\n修订稿');
  });

  it('allows a whole-item snapshot to redistribute the available space across changed parts', () => {
    const first = 'a'.repeat(MAX_PUBLIC_REASONING_UNITS - 5);
    const summary = new PublicReasoningSummary();
    summary.observe(delta('标题'));
    summary.observe(delta(first, 1));
    const item = native({ type: 'response.output_item.done', item: published(first, '标题') });
    expect(summary.observe(item)).toBe(true);
    expect(summary.observe(item)).toBe(false);
    expect(summary.truncated).toBe(false);
    expect(summary.value).toBe(first + '\n\n标题');
  });

  it('caps live and final snapshots at the renderer limit and reports clipping explicitly', () => {
    const full = '摘'.repeat(MAX_PUBLIC_REASONING_UNITS);
    const summary = new PublicReasoningSummary();
    expect(summary.observe(delta(full))).toBe(true);
    expect(summary.value).toBe(full);
    expect(summary.truncated).toBe(false);
    expect(summary.observe(delta('超出'))).toBe(true);
    expect(summary.truncated).toBe(true);
    expect(summary.value).toBe(full.slice(1) + '…');
    expect(summary.observe(delta('不能继续追加'))).toBe(false);
    const boundary = 'a'.repeat(MAX_PUBLIC_REASONING_UNITS - 2);
    for (const events of [
      [delta(boundary), delta('🙂更多')],
      [completed(published(boundary + '🙂更多'))],
      [delta(boundary), delta('更多', 1)],
      [native({ type: 'response.reasoning_summary_text.done', text: boundary + '🙂更多' })],
    ])
      expect(settledReasoningSummaryDetails(events)).toEqual({
        reasoningSummary: boundary + '…',
        reasoningSummaryTruncated: true,
      });
    expect(summary.observe(completed(published('最终精简版')))).toBe(true);
    expect(summary.value).toBe('最终精简版');
    expect(summary.truncated).toBe(false);
    expect(
      settledReasoningSummaryDetails([
        delta(full + '额外内容'),
        native({ type: 'response.reasoning_summary_text.done', text: '更正后的段落' }),
        delta('第二段', 1),
      ]),
    ).toEqual({ reasoningSummary: '更正后的段落\n\n第二段' });
  });
});

describe('independent public answer and desktop summary cursors', () => {
  it('wakes readers for a summary-only update while retaining each reader’s own visibility', async () => {
    const readers = new PreviewReaders();
    const request = { taskId: 'task', runId: 'run', waitMs: 1000 };
    const handle = { controller: new AbortController(), runId: request.runId };
    const notify = vi.fn(() => readers.changed(request.taskId, request.runId));
    const start = observeExecutionTurn(handle, notify);
    const turn = {
      taskId: request.taskId,
      runId: request.runId,
      operationId: 'op',
      id: 'turn',
      ordinal: 1,
      turnKey: 'turn-1',
      inputVersion: 1,
      contractVersion: 1,
      status: 'ADMITTED' as const,
      contextArtifactHash: 'a'.repeat(64),
      requestArtifactHash: 'b'.repeat(64),
      responseArtifactHash: null,
      proposalKind: null,
    };
    const visible = { ...request, ...desktop, readerId: randomUUID() };
    const legacy = { ...request, readerId: randomUUID() };
    const hidden = start({ ...turn, operationId: 'report', dialogueReportWorkUnitId: 'unit' })!;
    hidden(delta('未交付的草稿'), 1);
    expect(readExecutionPreview(handle, visible)).toBeNull();
    const observe = start(turn)!;
    notify.mockClear();
    try {
      const summary = readers.read(visible, () => readExecutionPreview(handle, visible));
      const answer = readers.read(legacy, () => readExecutionPreview(handle, legacy));
      observe(native({ type: 'response.reasoning_text.delta', delta: 'PRIVATE' }), 1);
      expect(notify).not.toHaveBeenCalled();
      observe(delta('检查中'), 2);
      expect(notify).toHaveBeenCalledOnce();
      await expect(summary).resolves.toMatchObject({
        reasoningSummary: '检查中',
        text: '',
        nextSequence: 2,
      });
      await expect(answer).resolves.toBeNull();
      handle.controller.abort();
      observe(delta('迟到的摘要'), 3);
      expect(readExecutionPreview(handle, visible)).toBeNull();
    } finally {
      readers.close();
    }
  });

  it('requires an explicit boolean opt-in without changing existing reader defaults', () => {
    const request = { taskId: 'task', runId: 'run' };
    expect(ReadAssistantPreviewSchema.parse(request)).not.toHaveProperty('includeReasoningSummary');
    expect(ReadAssistantPreviewSchema.parse({ ...request, ...desktop })).toMatchObject(desktop);
    for (const flag of ['true', 1, {}, null]) {
      expect(
        ReadAssistantPreviewSchema.safeParse({ ...request, includeReasoningSummary: flag }).success,
      ).toBe(false);
    }
    const preview = new AssistantPreview('op');
    preview.observe(delta('公开摘要'), 1);
    expect(preview.read({})).toBeNull();
    preview.observe({ type: 'text', delta: '正文' }, 2);
    const answer = preview.read({})!;
    expect(answer).not.toHaveProperty('reasoningSummary');
    preview.observe(delta('更新'), 3);
    const cursor = { operationId: 'op', afterSequence: 2 };
    const legacy = preview.read(cursor)!;
    expect(legacy).toMatchObject({ text: '', nextSequence: 2, reset: false });
    expect(legacy).not.toHaveProperty('reasoningSummary');
    expect(assistantPreviewAdvanced(legacy, answer)).toBe(false);
    expect(preview.read({ ...cursor, ...desktop })).toMatchObject({
      text: '',
      nextSequence: 3,
      reasoningSummary: '公开摘要更新',
    });
  });

  it('accepts summary-only baselines and replaces snapshots while appending only new answer text', () => {
    const preview = new AssistantPreview('op');
    preview.observe(delta('先检查'), 2);
    const first = preview.read(desktop)!;
    expect(first).toEqual({
      operationId: 'op',
      fromSequence: 0,
      nextSequence: 2,
      text: '',
      reset: true,
      truncated: false,
      reasoningSummary: '先检查',
    });
    expect(clearsAssistantPreview(first)).toBe(false);
    expect(mergeAssistantPreview(null, first)).toBe(first);
    preview.observe(delta('重复帧'), 2);
    preview.observe(delta('配置'), 4);
    const second = preview.read(after(first))!;
    expect(second).toMatchObject({
      fromSequence: 2,
      nextSequence: 4,
      text: '',
      reasoningSummary: '先检查配置',
    });
    expect(assistantPreviewAdvanced(second, first)).toBe(true);
    const current = mergeAssistantPreview(first, second)!;
    expect(mergeAssistantPreview(current, second)).toBe(current);
    expect(mergeAssistantPreview(current, first)).toBe(current);
    preview.observe({ type: 'text', delta: '正文一' }, 5);
    const prose = preview.read(after(current))!;
    expect(previewNeedsBaseline(first, prose)).toBe(true);
    expect(mergeAssistantPreview(first, prose)).toBe(first);
    const withText = mergeAssistantPreview(current, prose)!;
    preview.observe(completed(published('已核对', '已确认')), 7);
    const snapshot = preview.read(after(withText))!;
    expect(snapshot.text).toBe('');
    const updated = mergeAssistantPreview(withText, snapshot)!;
    expect(updated).toMatchObject({ text: '正文一', reasoningSummary: '已核对\n\n已确认' });
    preview.observe({ type: 'text', delta: '正文二' }, 8);
    const last = mergeAssistantPreview(updated, preview.read(after(updated))!);
    expect(last).toMatchObject({ text: '正文一正文二', reasoningSummary: '已核对\n\n已确认' });
    expect(preview.read({})).toMatchObject({ text: '正文一正文二' });
    expect(preview.read({})).not.toHaveProperty('reasoningSummary');
  });

  it('keeps tool arguments private and the answer byte budget independent from the summary', () => {
    const preview = new AssistantPreview('op');
    preview.observe(delta('a'.repeat(5000)), 1);
    preview.observe(
      { type: 'tool', id: 'call', name: 'read', arguments: 'PRIVATE', complete: false, native: {} },
      2,
    );
    expect(preview.read({})).toMatchObject({ text: '', preparingTools: 1 });
    expect(preview.read(desktop)).toMatchObject({
      text: '',
      preparingTools: 1,
      reasoningSummary: 'a'.repeat(5000),
      truncated: false,
    });
    const text = 'x'.repeat(ASSISTANT_PREVIEW_MAX_BYTES);
    preview.observe({ type: 'text', delta: text + 'extra' }, 3);
    expect(preview.read(desktop)).toMatchObject({ text, truncated: true });
    preview.observe(completed(published('最终摘要')), 4);
    expect(preview.read(desktop)).toMatchObject({
      text,
      reasoningSummary: '最终摘要',
      nextSequence: 4,
    });
  });
});

describe('summary retirement', () => {
  const failure: ProviderEvent = {
    type: 'error',
    error: { code: 'NETWORK', status: null, retryable: true, message: 'offline' },
  };
  it.each(['cancelled', 'refusal', 'error', 'missing_terminal', 'truncated'] as const)(
    'clears a summary-only page on %s and ignores late native output',
    (reason) => {
      const preview = new AssistantPreview('old');
      preview.observe(delta('临时摘要'), 1);
      const old = preview.read(desktop)!;
      preview.observe(finish(reason), 2);
      preview.observe(delta('延迟数据'), 3);
      expect(preview.read(desktop)).toBeNull();
      const clear = preview.read(after(old))!;
      expect(clear).toMatchObject({ text: '', reset: true, nextSequence: 2 });
      expect(clear).not.toHaveProperty('reasoningSummary');
      expect(clearsAssistantPreview(clear)).toBe(true);
      expect(mergeAssistantPreview(old, clear)).toBeNull();
      const next = { ...old, operationId: 'new', reasoningSummary: '新摘要' };
      expect(mergeAssistantPreview(old, next)).toBe(next);
      expect(mergeAssistantPreview(next, clear)).toBe(next);
    },
  );

  it('drops both fields on refusal or cancellation but keeps already visible prose on failure', () => {
    for (const terminal of [finish('cancelled'), finish('refusal'), finish('error'), failure]) {
      const preview = new AssistantPreview('op');
      preview.observe(delta('临时摘要'), 1);
      preview.observe({ type: 'text', delta: '已收到的文字' }, 2);
      const old = preview.read(desktop)!;
      preview.observe(terminal, 3);
      preview.observe(completed(published('晚到摘要')), 4);
      const update = preview.read(after(old))!;
      expect(update).not.toHaveProperty('reasoningSummary');
      const merged = mergeAssistantPreview(old, update);
      if (terminal.type === 'finish' && ['cancelled', 'refusal'].includes(terminal.reason)) {
        expect(merged).toBeNull();
      } else {
        expect(merged?.text).toBe('已收到的文字');
        expect(merged).not.toHaveProperty('reasoningSummary');
      }
    }
  });
});
