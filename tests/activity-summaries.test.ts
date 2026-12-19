import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { activityBursts } from '../apps/desktop/src/renderer/features/chat/activity-burst.js';
import { presentReadSequences } from '../apps/desktop/src/renderer/features/chat/read-sequence.js';
import {
  rememberChoice,
  setSummaryMode,
} from '../apps/desktop/src/renderer/features/chat/summary-mode.js';
import { TranscriptMessages } from '../apps/desktop/src/renderer/workspace-messages-view.js';

// Render the inputs received by each disclosure. In the app the reader controls
// which of these is open, independently of the tool receipts underneath.
vi.mock('../apps/desktop/src/renderer/features/chat/summary-disclosure.js', () => ({
  SummaryDisclosure: (props: { operationId: string; text: string; truncated?: boolean }) =>
    createElement(
      'output',
      { 'data-op': props.operationId, 'data-clipped': props.truncated },
      props.text,
    ),
}));

type Message = UserTaskView['messages'][number];
function message(id: string, fields: Partial<Message> = {}): Message {
  return {
    id,
    role: 'assistant',
    kind: 'tool',
    operationId: 'op-' + id,
    turnId: 'turn-' + id,
    excerpt: 'Requested 1 tool operation(s).',
    ...fields,
  } as Message;
}

function fixture(
  messages: Message[],
  missing: string[] = [],
  papers: string[] = [],
  changed?: string,
) {
  const receipts = new Map(
    messages
      .filter((entry) => !missing.includes(entry.id))
      .map(({ id, turnId }) => {
        const entry: ActivityEntry = {
          id,
          taskId: 'task',
          turnId,
          kind: 'search',
          tool: 'workspace.search',
          target: 'query-' + id,
          status: 'OK',
          reason: null,
          files: [],
          startedAt: null,
          endedAt: null,
          durationMs: null,
        };
        return [id, { turnId: turnId!, entries: [entry] }];
      }),
  );
  const changes = changed ? new Map([[changed, ['change report']]]) : undefined;
  const bursts = activityBursts(messages, receipts, new Set(papers), changes);
  const rows = messages.map(({ id }) => (bursts.inside.has(id) ? null : 'row-' + id));
  const html = renderToStaticMarkup(
    createElement('main', null, ...presentReadSequences(messages, rows, bursts, changes)),
  );
  return { html, bursts, receipts };
}

describe('public summaries for activity stages', () => {
  it('puts the public stage before the narration and its closed receipt in the actual transcript', () => {
    const messages = [
      message('a', { reasoningSummary: '阶段说明', excerpt: '执行前说明' }),
      message('b', { reasoningSummary: '同批次的另一项说明', excerpt: '第二次说明' }),
    ];
    const { receipts } = fixture(messages);
    const view = { task: { id: 'task' }, operations: [] };
    const task = { view, messages, turns: [], root: { goal: '查阅文件' }, toolRequests: [] };
    const html = renderToStaticMarkup(
      createElement(TranscriptMessages, {
        task,
        view,
        page: { ...task, messagePage: { latest: true, atStart: true } },
        messageActivities: receipts,
      } as unknown as ComponentProps<typeof TranscriptMessages>),
    );
    expect(html).toMatch(
      /阶段说明.*执行前说明.*<details.*<\/details>.*同批次的另一项说明.*第二次说明.*<details/,
    );
    expect(html.match(/<output /g)).toHaveLength(2);
    expect(html).not.toContain('class="flow-body"');
  });

  it('separates new stages before compressing or paging consecutive searches', () => {
    const requests = Array.from({ length: 10 }, (_, i) =>
      message(String(i), {
        ...(i === 0 || i === 1 ? { reasoningSummary: '先检查文件' } : {}),
        ...(i === 8 ? { reasoningSummary: '再检查日期' } : {}),
      }),
    );
    const live = fixture(requests);
    expect([...live.bursts.runs.keys()]).toEqual(['0', '8']);
    expect(live.html).toMatch(/先检查文件.*row-0.*再检查日期.*row-8/);
    expect(live.html.match(/<output /g)).toHaveLength(2);
    expect(live.html).not.toContain('read-sequence-toggle');
    const settled = fixture([...requests, message('answer', { kind: 'answer', excerpt: 'Done' })]);
    expect(settled.html).toContain('aria-expanded="false"');
    expect(settled.html).toMatch(/read-sequence-summaries.*思考摘要.*2<\/small>/);
    expect(settled.html.match(/<output /g)).toHaveLength(2);
  });

  it('honors full reading and an explicitly opened preview when mounting settled history', () => {
    const messages = [
      message('a', { reasoningSummary: '先查看' }),
      message('b'),
      message('c', { reasoningSummary: '再核对' }),
      message('d'),
      message('final', { kind: 'answer', excerpt: '回答' }),
    ];
    try {
      setSummaryMode('full');
      expect(fixture(messages).html).toContain('aria-expanded="true"');
      setSummaryMode('manual');
      expect(fixture(messages).html).toContain('aria-expanded="false"');
      rememberChoice('op-c', 'excerpt');
      expect(fixture(messages).html).toContain('aria-expanded="true"');
      rememberChoice('op-c', 'closed');
      expect(fixture(messages).html).toContain('aria-expanded="false"');
    } finally {
      setSummaryMode('auto');
    }
  });

  it('retains an operation and its clipping flag before receipts arrive and beside changes', () => {
    const request = message('read', {
      reasoningSummary: '    ' + '前文'.repeat(2400),
      reasoningSummaryTruncated: true,
    });
    for (const result of [
      fixture([request], ['read']),
      fixture([request]),
      fixture([request], [], ['turn-read']),
    ]) {
      expect(result.html).toContain('data-op="op-read" data-clipped="true"');
      expect(result.html).toContain(request.reasoningSummary);
      expect(result.html.match(/<output /g)).toHaveLength(1);
    }
    const result = fixture([request, message('next')], [], [], 'read');
    expect(result.html).toMatch(/op-read.*row-read.*change report.*row-next/);
  });

  it('retains public stages presented by separate activity cards', () => {
    const { html } = fixture([
      message('a', { kind: 'recall', reasoningSummary: '甲' }),
      message('b', { kind: 'request_reasoning', reasoningSummary: '乙' }),
      message('c', { kind: 'cluster', reasoningSummary: '丙' }),
    ]);
    expect(html).toMatch(/甲.*row-a.*乙.*row-b.*丙.*row-c/);
  });

  it('does not let a repeated caption hide a provider limit or duplicate a shared operation', () => {
    const { html } = fixture([
      message('a', { reasoningSummary: '同一行', excerpt: '同一行' }),
      message('b', { reasoningSummary: '同一行', reasoningSummaryTruncated: true }),
      message('c', {
        kind: 'recall',
        operationId: 'op-b',
        reasoningSummary: '同一行',
        reasoningSummaryTruncated: true,
      }),
    ]);
    expect(html.match(/<output /g)).toHaveLength(1);
    expect(html).toContain('data-op="op-b" data-clipped="true"');
  });

  it('skips duplicate narration, summary owners, private and whitespace fields', () => {
    const { html } = fixture([
      message('a', { reasoningSummary: '与进度一致', excerpt: '与进度一致' }),
      message('b', { reasoningSummary: '与回答一致' }),
      message('c', { reasoningSummary: '内部操作', internal: true }),
      message('d', { reasoningSummary: '推理工作单元', reasoningWorkUnitId: 'hidden' }),
      message('e', { reasoningSummary: '   ' }),
      message('f', { reasoningSummary: '与回答一致', kind: 'answer', operationId: 'op-b' }),
    ]);
    expect(html).not.toMatch(/<output |内部操作|推理工作单元/);
  });
});
