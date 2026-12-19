import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatWelcome } from '../apps/desktop/src/renderer/welcome.js';
import { ComposerActions } from '../apps/desktop/src/renderer/workspace-composer-view.js';

function actions(patch: Record<string, unknown> = {}) {
  const props = {
    task: { view: { task: { status: 'READY' } }, run: { state: 'ACTIVE' }, allowedActions: {} },
    active: true,
    requiresQueue: true,
    delivery: 'advance',
    attachments: { hasItems: false },
    isPending: () => false,
    message: '',
    reasoning: { selection: {} },
    submissionLabel: '下个边界应用并推进',
    ...patch,
  } as unknown as ComponentProps<typeof ComposerActions>;
  return renderToStaticMarkup(createElement(ComposerActions, props));
}

describe('composer during an active reply', () => {
  it('keeps stop available while composing or attaching the next message', () => {
    const idle = actions();
    expect(idle).toContain('aria-label="停止当前执行"');
    expect(idle).not.toContain('type="submit"');
    for (const draft of [{ message: '下一条' }, { attachments: { hasItems: true } }]) {
      const html = actions(draft);
      expect(html).toContain('aria-label="停止当前执行"');
      expect(html).toContain('aria-label="下个边界应用并推进"');
      expect(html).toContain('>排队<');
    }
  });

  it('distinguishes a queued draft, an interrupt and a retry of a frozen submission', () => {
    const message = '补充说明';
    expect(actions({ message, delivery: 'save' })).toContain('>排队保存<');
    expect(actions({ message, delivery: 'interrupt' })).toContain('>中断并发送<');
    const pending = actions({ message, pendingSubmission: { submissionId: 'pending' } });
    expect(pending).toContain('>重试<');
    expect(pending).not.toContain('>排队<');
    expect(actions({ message, reasoningDraft: true })).not.toContain('>排队<');
    expect(
      actions({
        message,
        reasoningDraft: true,
        reasoning: { selection: { poolExecution: { kind: 'SINGLE' } } },
      }),
    ).toContain('title="独立求解"');
    expect(actions({ message, active: false, requiresQueue: false })).not.toContain('停止当前执行');
  });
});

function welcome(hardConstraints: string[], pending = false) {
  const props = {
    draft: { mode: 'coding', rootGoal: '检查项目', hardConstraints },
    attachments: { entries: [], selections: [], ready: true },
    projects: [],
    presets: [],
    preset: { primary: { modelBinding: { model: 'local' } }, collaboration: { kind: 'SINGLE' } },
    pending,
  } as unknown as ComponentProps<typeof ChatWelcome>;
  return renderToStaticMarkup(createElement(ChatWelcome, props));
}

describe('welcome draft context', () => {
  it('shows nonempty constraint count and explains invalid drafts', () => {
    expect(welcome(['   ', '保留原始数据'])).toContain('1 条硬约束');
    expect(welcome(Array(33).fill('保留原始数据'))).toContain('硬约束最多 32 条');
    expect(welcome(['x'.repeat(8193)])).toContain('每条硬约束最多 8192 字符');
  });

  it('hides editing shortcuts when the first submission is frozen', () => {
    expect(welcome([])).toContain('aria-label="准备任务"');
    expect(welcome([], true)).not.toContain('aria-label="准备任务"');
  });
});
