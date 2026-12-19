import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { UserSubagentView } from '../packages/contracts/src/subagent.js';
import type { ActivityEntry } from '../packages/contracts/src/activity.js';
import type { AssistantPreviewPage } from '../packages/contracts/src/assistant-preview.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { ActivityBurst } from '../apps/desktop/src/renderer/features/chat/activity-burst.js';
import { mergeAssistantPreview } from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';
import { ToolActivity } from '../apps/desktop/src/renderer/features/chat/tool-activity.js';
import { ActivityRows } from '../apps/desktop/src/renderer/features/chat/activity-inline.js';
import { rowsOf } from '../apps/desktop/src/renderer/features/chat/activity-format.js';
import * as subagentHistory from '../apps/desktop/src/renderer/subagent-history.js';
import { TranscriptMessages } from '../apps/desktop/src/renderer/workspace-messages-view.js';

const task = {
  view: { task: { id: 'chat' } },
  root: { goal: '查看目录' },
  toolRequests: [],
} as unknown as UserTaskView;
const base: ActivityEntry = {
  id: 'list',
  taskId: 'chat',
  turnId: 't',
  tool: 'workspace.list',
  kind: 'tool',
  target: null,
  status: 'RUNNING',
  startedAt: null,
  endedAt: null,
  durationMs: null,
  files: [],
  reason: null,
};
const prose = '我已列出文件。';
const page: AssistantPreviewPage = {
  operationId: 'op',
  nextSequence: 1,
  reset: true,
  text: '',
  truncated: false,
  preparingTools: 1,
};
function tool(entry?: ActivityEntry) {
  return renderToStaticMarkup(
    createElement(ToolActivity, {
      hash: 'hash',
      proposalHash: null,
      kind: 'tool',
      excerpt: prose,
      task,
      ...(entry ? { group: { turnId: 't', entries: [entry] } } : {}),
    }),
  );
}

describe('tool activity in the transcript', () => {
  it('uses recorded outcomes even when model prose claims success', () => {
    expect(tool()).toContain('暂无执行记录');
    for (const [state, label] of [
      ['QUEUED', '已排队'],
      ['DISPATCHED', '正在调用'],
      ['RECOVERY_REQUIRED', '等待恢复'],
    ] as const) {
      const html = tool({ ...base, pendingState: state });
      expect(html).toContain(label);
      expect(html).not.toContain(prose);
    }
    expect(tool({ ...base, status: 'OK' })).toContain('已列出');
    expect(tool({ ...base, status: 'FAILED' })).toContain('失败');
  });

  it('keeps distinct outcomes in a collapsed sequence', () => {
    const parts = [
      {
        group: { turnId: 'a', entries: [{ ...base, pendingState: 'QUEUED' as const }] },
        note: prose,
      },
      { group: { turnId: 'b', entries: [{ ...base, status: 'FAILED' as const }] }, note: null },
    ];
    const html = renderToStaticMarkup(createElement(ActivityBurst, { parts, task }));
    expect(html).toContain('1 项已排队，1 项失败');
    expect(html).not.toContain('进行中');
    expect(html).not.toContain(prose);
  });

  it('opens a recorded delegation by its originating request and shows its own child status', () => {
    const children = [
      { toolRequestId: 'other', state: 'SUCCEEDED', goal: '其他任务' },
      { toolRequestId: 'delegate', state: 'ORPHANED', goal: '核对计时器' },
    ] as UserSubagentView[];
    const stub = vi.spyOn(subagentHistory, 'useSubagentList').mockReturnValue({
      taskId: 'chat',
      records: children,
      error: '',
    });
    try {
      const html = renderToStaticMarkup(
        createElement(ActivityRows, {
          task,
          rows: rowsOf({ ...base, id: 'delegate', tool: 'agent.delegate', status: 'FAILED' }),
        }),
      );
      expect(html).toContain('data-tool-request-id="delegate"');
      expect(html).toContain('核对计时器');
      expect(html).toContain('子代理已中断');
      expect(html).toContain('委派请求失败');
      expect(html).not.toContain('其他任务');
    } finally {
      stub.mockRestore();
    }
  });

  it('preserves prose across count-only updates and clears preparation on reset', () => {
    expect(mergeAssistantPreview(null, page)).toEqual(page);
    const prose = mergeAssistantPreview(page, {
      ...page,
      fromSequence: 1,
      nextSequence: 2,
      reset: false,
      text: '先查看目录。',
    });
    const next = mergeAssistantPreview(prose, {
      ...page,
      fromSequence: 2,
      nextSequence: 3,
      reset: false,
      preparingTools: 2,
    });
    expect(next).toMatchObject({ text: '先查看目录。', preparingTools: 2 });
    expect(mergeAssistantPreview(next, { ...page, operationId: 'next' })?.text).toBe('');
    const reset = { ...page, nextSequence: 3 };
    delete reset.preparingTools;
    expect(mergeAssistantPreview(next, reset)).toBeNull();
    expect(mergeAssistantPreview(next, { ...reset, reset: false })).toMatchObject({
      text: '先查看目录。',
    });
  });

  it('shows preparation without an empty reply bubble, alongside any public prose', () => {
    const html = (preview: AssistantPreviewPage) =>
      renderToStaticMarkup(
        createElement(TranscriptMessages, {
          preview,
          page: { messages: [], messagePage: { latest: true, atStart: true } },
          lastAssistantId: 'older',
          messageActivities: new Map(),
          task,
          view: task.view,
          liveActivity: '正在等待首段回复',
        } as unknown as ComponentProps<typeof TranscriptMessages>),
      );
    expect(html(page)).toContain('正在准备工具调用');
    expect(html(page)).not.toContain('回复预览');
    expect(html(page)).not.toContain('正在等待首段回复');
    const withText = html({ ...page, preparingTools: 2, text: '先查看目录。' });
    expect(withText).toContain('正在准备 2 个工具调用');
    expect(withText).toContain('先查看目录。');
  });
});
