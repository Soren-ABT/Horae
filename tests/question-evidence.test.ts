import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import type { UserQuestionView, UserTaskView } from '../packages/contracts/src/user-task.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { QuestionAnswer } from '../apps/desktop/src/renderer/question-card.js';

afterEach(() => {
  setInterfaceLanguage('zh-CN');
});

function fixture() {
  const scope = { taskId: 'task', inputVersion: 3, contractVersion: 2 };
  const task = {
    view: {
      task: { ...scope, id: 'task', revision: 7, stopReason: 'NEEDS_INPUT', status: 'READY' },
    },
    run: { ...scope, id: 'run', state: 'STOPPED', reason: 'NEEDS_INPUT' },
    turns: [{ ...scope, id: 'turn', runId: 'run', proposalKind: 'needs_input', status: 'SETTLED' }],
    messages: [],
    toolRequests: [],
  } as unknown as UserTaskView;
  const view: UserQuestionView = {
    taskId: 'task',
    questionId: 'turn',
    createdAt: '2026-01-01T00:00:00.000Z',
    unverifiedTestClaims: true,
    question: {
      prompt: 'What next?',
      options: [
        { id: 'check', label: 'Rerun <tests>', description: 'All tests passed.' },
        { id: 'skip', label: 'Finish' },
      ],
      multiSelect: false,
      allowCustom: false,
    },
  };
  return {
    task,
    view,
    render: () => renderToStaticMarkup(createElement(QuestionAnswer, { task, view })),
  };
}

it.each(['zh-CN', 'en-US'] as const)(
  'renders the warning before the unchanged prompt and choices (%s)',
  (language) => {
    setInterfaceLanguage(language);
    const { view, render } = fixture();
    const html = render();
    expect(html).toContain('role="note"');
    expect(html).toContain(
      language === 'zh-CN' ? '测试结果未经独立验证' : 'have not been independently verified',
    );
    expect(html.indexOf('role="note"')).toBeLessThan(html.indexOf(view.question.prompt));
    expect(html).toContain('Rerun &lt;tests&gt;');
    expect(html).toContain('All tests passed.');
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
    delete view.unverifiedTestClaims;
    expect(render()).not.toContain('role="note"');
  },
);

it.each(['task', 'question', 'turn', 'run', 'version', 'stop'] as const)(
  'does not present a response from a previous %s',
  (kind) => {
    const { view, task, render } = fixture();
    if (kind === 'task') view.taskId = 'earlier';
    if (kind === 'question') view.questionId = 'earlier';
    if (kind === 'turn') task.turns[0]!.id = 'later';
    if (kind === 'run') task.run!.id = 'later';
    if (kind === 'version') task.view.task.inputVersion++;
    if (kind === 'stop') task.run!.reason = 'DELIVERED';
    expect(render()).toBe('');
  },
);
it('does not offer workspace access as an ordinary selection', () => {
  const { view, render } = fixture();
  view.question.options[0]!.id = 'workspace_access';
  expect(render()).not.toContain('aria-pressed');
  expect(render()).toContain('选项本身不会授权');
});
