import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ComposerSubmit,
  SubmissionFeedback,
} from '../apps/desktop/src/renderer/workspace-composer-view.js';
import { createWorkspaceRunAction } from '../apps/desktop/src/renderer/workspace-run-action.js';
import { RunDetails } from '../apps/desktop/src/renderer/workspace-run-history-view.js';

const reason = 'REASONING_PARTICIPATION_UNCONFIRMED';
const identity = { taskId: 'task-auto', pendingSubmissionId: null };
function fixture() {
  const run = { id: 'run-auto', state: 'PAUSED', reason, stepsAllocated: 2, maxSteps: 12 };
  const allowedActions = { resume: true, append: true };
  return {
    run,
    task: { view: { task: { id: identity.taskId, status: 'READY' } }, run, allowedActions },
    allowedActions,
    reasoning: {},
    attachments: { hasItems: false },
    message: '',
    submissionLabel: '提交并推进',
    sendDisabled: false,
    isPending: () => false,
    steps: '12',
    delivery: 'advance',
    currentSubmissionAction: () => identity,
    perform: (_: string, job: () => Promise<unknown>) => job(),
    ref: { taskId: identity.taskId, expectedRevision: 3 },
    submitMessage: vi.fn(),
  };
}
function composer(props: ReturnType<typeof fixture>) {
  return [
    renderToStaticMarkup(
      createElement(
        SubmissionFeedback,
        props as unknown as ComponentProps<typeof SubmissionFeedback>,
      ),
    ),
    renderToStaticMarkup(
      createElement(ComposerSubmit, props as unknown as ComponentProps<typeof ComposerSubmit>),
    ),
  ].join('');
}
function activate(props: ReturnType<typeof fixture>) {
  createWorkspaceRunAction(props as unknown as Parameters<typeof createWorkspaceRunAction>[0])(
    identity,
  );
}
afterEach(() => vi.unstubAllGlobals());

describe('ordinary AUTO participation pause in the workspace', () => {
  it('explains the missing answer in both surfaces and resumes this run only on activation', () => {
    const props = fixture();
    const resumeUserTask = vi.fn();
    vi.stubGlobal('window', { horae: { resumeUserTask } });
    const html = composer(props);
    const details = renderToStaticMarkup(
      createElement(RunDetails, props as unknown as ComponentProps<typeof RunDetails>),
    );
    for (const surface of [html, details]) {
      expect(surface).toContain('没有对应的讨论记录');
      expect(surface).toContain('本轮已暂停，尚未发布答复');
      expect(surface).not.toContain(reason);
    }
    expect(html).toContain('role="status"');
    expect(html).toContain('点击输入框右下角的箭头可恢复任务');
    expect(html).toContain('aria-label="恢复任务" title="恢复任务"');
    expect(resumeUserTask).not.toHaveBeenCalled();
    activate(props);
    expect(resumeUserTask).toHaveBeenCalledExactlyOnceWith({ ...props.ref, runId: props.run.id });
    expect(props.submitMessage).not.toHaveBeenCalled();
  });

  it('reflects the current submission mode when the user has a draft', () => {
    const props = fixture();
    props.message = '补充一句说明';
    props.submissionLabel = '保存为任务消息';
    expect(composer(props)).toContain('点击输入框右下角的箭头可保存为任务消息');
    expect(composer(props)).not.toContain('恢复任务');
    activate(props);
    expect(props.submitMessage).toHaveBeenCalledExactlyOnceWith(identity);
  });

  it('keeps the reason visible when the button is disabled and clears the notice after resume', () => {
    const props = fixture();
    props.sendDisabled = true;
    expect(composer(props)).toContain('本轮已暂停');
    expect(composer(props)).toContain('disabled=""');
    expect(composer(props)).not.toContain('点击输入框右下角的箭头');
    props.run.state = 'ACTIVE';
    expect(composer(props)).not.toContain('本轮已暂停');
    props.run = { ...props.run, state: 'PAUSED', reason: 'USER_PAUSED' };
    expect(composer(props)).not.toContain('本轮已暂停');
  });
});
