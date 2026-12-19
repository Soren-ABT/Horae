import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { QueuedInput, queueNeedsReceipt } from '../apps/desktop/src/renderer/queued-input.js';
import type { TaskView } from '../packages/contracts/src/task-view.js';

it('offers a local receipt check for a blocked pending message only when permitted', () => {
  const messages = [
    {
      submissionId: 'correction',
      sequence: 1,
      messageExcerpt: '改用西门。',
      messageTruncated: false,
    },
  ];
  const onReconcile = vi.fn<() => Promise<TaskView>>();
  const render = (waitingForReceipt: boolean, cancelled: boolean, permitted: boolean) =>
    renderToStaticMarkup(
      createElement(QueuedInput, {
        taskId: 'queue-task',
        inbox: null,
        messages,
        waitingForReceipt,
        cancelled,
        onReconcile: permitted ? onReconcile : undefined,
        onApply: vi.fn(),
      }),
    );
  expect(render(true, false, true)).toContain('核对本地回执');
  expect(render(true, false, false)).toContain('消息已保存，尚未应用');
  expect(render(true, false, false)).not.toContain('核对本地回执');
  expect(render(false, false, true)).not.toContain('核对本地回执');
  expect(render(false, false, true)).toContain('发送队首消息');
  expect(render(true, false, true)).not.toContain('发送队首消息');
  expect(render(true, true, true)).toContain('任务已取消');
  expect(render(true, true, true)).not.toContain('核对本地回执');
  expect(onReconcile).not.toHaveBeenCalled();
});

it('keeps a zero-cost unknown operation from enabling the pending input', () => {
  const view = {
    task: { stopReason: null },
    budget: { unknown: 0 },
    operations: [{ status: 'UNKNOWN' }],
  } as TaskView;
  expect(queueNeedsReceipt(view)).toBe(true);
  view.operations[0]!.status = 'SUCCEEDED';
  expect(queueNeedsReceipt(view)).toBe(false);
  view.budget.unknown = 1;
  expect(queueNeedsReceipt(view)).toBe(true);
});
