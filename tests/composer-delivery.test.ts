import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerActions } from '../apps/desktop/src/renderer/workspace-composer-view.js';
import { QueuedInput } from '../apps/desktop/src/renderer/queued-input.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';

function actions(overrides: Record<string, unknown> = {}) {
  const props = {
    active: true,
    requiresQueue: true,
    delivery: 'advance',
    message: '把统计口径加到周报。',
    task: { view: { task: { status: 'READY' } }, run: { state: 'ACTIVE' }, allowedActions: {} },
    attachments: { hasItems: false },
    isPending: () => false,
    reasoning: { selection: {} },
    submissionLabel: '下个边界应用并推进',
    ...overrides,
  } as unknown as ComponentProps<typeof ComposerActions>;
  return renderToStaticMarkup(createElement(ComposerActions, props));
}

function queue(count: number, waitingForReceipt = false) {
  return renderToStaticMarkup(
    createElement(QueuedInput, {
      taskId: 'current',
      inbox: null,
      messages: Array.from({ length: count }, (_, i) => ({
        submissionId: 's' + i,
        sequence: i + 1,
        messageExcerpt: '补充\n说明' + i,
        messageTruncated: i === 0,
        ...(i === 0 && { reorderable: false as const }),
      })),
      cancelled: false,
      waitingForReceipt,
      onApply: vi.fn(),
    }),
  );
}

afterEach(() => setInterfaceLanguage('zh-CN'));

describe('follow-up delivery', () => {
  it('keeps the chooser separate from the submit and stop actions', () => {
    const html = actions();
    expect(html.match(/type="submit"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="停止当前执行"');
    expect(html).toContain('data-icon="queue"');
    expect(html).toContain(
      'type="button" class="composer-delivery-trigger" aria-haspopup="menu" aria-expanded="false"',
    );
    expect(html).not.toContain('role="menuitemradio"');
    expect(actions({ message: '', attachments: { hasItems: true } })).toContain(
      'composer-delivery-trigger',
    );
    expect(actions({ delivery: 'interrupt' })).toContain('data-icon="interrupt-and-send"');
    expect(actions({ delivery: 'save' })).toContain('data-icon="inbox"');
  });

  it('hides empty resume while an approval is pending without blocking new queued messages', () => {
    const paused = { active: false, message: '', allowedActions: { resume: true, append: true } };
    expect(actions(paused)).toContain('aria-label="恢复任务"');
    const pending = { ...paused, awaitingApproval: true };
    expect(actions(pending)).not.toContain('type="submit"');
    expect(actions({ ...pending, message: '   ' })).not.toContain('type="submit"');
    for (const draft of [{ message: '附加信息' }, { attachments: { hasItems: true } }]) {
      const html = actions({ ...pending, ...draft });
      expect(html).toContain('aria-label="下个边界应用并推进"');
      expect(html).toContain('data-icon="queue"');
      expect(html).toContain('composer-delivery-trigger');
      expect(html).not.toContain('aria-label="恢复任务"');
    }
  });
  it('never exposes a policy switch on a frozen retry, a reasoning request or an empty draft', () => {
    const pending = actions({ pendingSubmission: { submissionId: 'frozen' } });
    expect(pending).toContain('data-icon="refresh"');
    for (const html of [
      pending,
      actions({ message: '   ' }),
      actions({ reasoningDraft: true }),
      actions({ allowedActions: { append: false } }),
      actions({ isPending: (label: string) => label === 'submit-user' }),
    ]) {
      expect(html).not.toContain('composer-delivery-trigger');
    }
    expect(
      actions({
        active: false,
        message: '',
        delivery: 'interrupt',
        allowedActions: { resume: true },
      }),
    ).not.toContain('interrupt-and-send');
  });

  it('lets the queue collapse without concealing a blocked receipt or reordering a locked item', () => {
    expect(queue(1)).not.toContain('queued-input-summary');
    const html = queue(3, true);
    expect(html).toContain('class="queued-input-summary"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('补充 说明0…');
    expect(html.match(/class="queued-input-handle"/g)).toHaveLength(2);
    expect(html.match(/aria-label="移出队列"/g)).toHaveLength(2);
    expect(html.indexOf('消息已保存，尚未应用')).toBeGreaterThan(html.indexOf('</ol>'));
    expect(html).not.toContain('发送队首消息');
  });

  it('localizes action names and preserves the user’s original language', () => {
    setInterfaceLanguage('en-US');
    expect(actions()).toContain('aria-label="Message delivery · Queue"');
    expect(actions({ delivery: 'interrupt' })).toContain(
      'aria-label="Message delivery · Interrupt and send"',
    );
    expect(queue(2)).toContain('Queued messages · 2');
    expect(queue(2)).toContain('补充 说明1');
  });
});
