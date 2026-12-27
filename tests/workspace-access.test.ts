import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserTaskView, UserQuestionView } from '../packages/contracts/src/user-task.js';
import type { ApprovalRequest } from '../packages/contracts/src/approval.js';
import type { PermissionStateView } from '../packages/contracts/src/sandbox.js';
import { ApprovalCard } from '../apps/desktop/src/renderer/approval-ui.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import {
  allowEditQuestions,
  EditQuestionSettings,
  WorkspaceAccessPrompt,
  workspaceAccessQuestion,
  workspaceAccessSource,
  workspaceAccessStep,
} from '../apps/desktop/src/renderer/workspace-access.js';

function taskWith(reason = 'NEEDS_INPUT') {
  const scope = { taskId: 'task', inputVersion: 3, contractVersion: 2 };
  return {
    view: {
      task: {
        id: 'task',
        ...scope,
        authorizationVersion: 5,
        status: 'READY',
        stopReason: reason,
        revision: 9,
      },
    },
    run: { ...scope, id: 'run', state: 'STOPPED', reason },
    turns: [
      {
        ...scope,
        id: 'turn',
        runId: 'run',
        status: 'SETTLED',
        operationId: 'operation',
        proposalKind: reason === 'NEEDS_INPUT' ? 'needs_input' : 'tool',
      },
    ],
    messages: [
      {
        ...scope,
        id: 'message',
        role: 'assistant',
        kind: 'tool',
        turnId: 'turn',
        operationId: 'operation',
        excerpt: 'Save a separate document.',
      },
    ],
    toolRequests: [
      {
        ...scope,
        state: 'FAILED',
        historical: false,
        reason,
        authorizationVersion: 5,
        sourceTurnId: 'turn',
        sourceOperationId: 'operation',
        call: { name: 'workspace.edit' },
      },
    ],
    projectGrant: null,
    workspace: null,
    allowedActions: { enableWorkspace: true },
  } as unknown as UserTaskView;
}
function question(id = 'workspace_access') {
  return {
    taskId: 'task',
    questionId: 'turn',
    createdAt: '2026-01-01',
    question: {
      prompt: 'Save the document?',
      multiSelect: false,
      allowCustom: false,
      options: [
        { id, label: 'Permit access' },
        { id: 'keep_read_only', label: 'Remain read-only' },
      ],
    },
  } satisfies UserQuestionView;
}
function permission() {
  return {
    view: {
      taskId: 'task',
      revision: 7,
      sandbox: 'read-only',
      approval: 'never',
    } as PermissionStateView,
    refresh: vi.fn(async () => {}),
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  setInterfaceLanguage('zh-CN');
});

describe('workspace access questions', () => {
  it.each([null, 'candidate'] as const)(
    'binds a kernel access prompt to the settled operation (%s)',
    (kind) => {
      const current = taskWith();
      current.turns[0]!.proposalKind = kind;
      expect(workspaceAccessQuestion(current, question())).toBe(false);
      current.messages[0]!.kind = 'needs_input';
      expect(workspaceAccessQuestion(current, question())).toBe(true);
      for (const patch of [
        { role: 'user' },
        { taskId: 'elsewhere' },
        { operationId: 'older' },
        { turnId: 'older' },
        { inputVersion: 2 },
        { contractVersion: 1 },
        { internal: true },
        { reasoningWorkUnitId: 'inner' },
      ]) {
        const changed = structuredClone(current);
        Object.assign(changed.messages[0]!, patch);
        expect(workspaceAccessQuestion(changed, question())).toBe(false);
      }
      current.view.task.status = 'CANCELLED';
      expect(workspaceAccessQuestion(current, question())).toBe(false);
    },
  );
  it('requires a current stopped root question with a dedicated option, never a label or stale record', () => {
    const task = taskWith();
    expect(workspaceAccessQuestion(task, question())).toBe(true);
    expect(workspaceAccessQuestion(task, question('other'))).toBe(false);
    expect(workspaceAccessQuestion(task, null)).toBe(false);
    expect(workspaceAccessQuestion(task, { ...question(), taskId: 'other' })).toBe(false);
    expect(workspaceAccessQuestion(task, { ...question(), questionId: 'previous' })).toBe(false);
    for (const patch of [
      { reason: 'DELIVERED' },
      { id: 'later' },
      { state: 'ACTIVE' },
      { inputVersion: 4 },
      { contractVersion: 4 },
    ]) {
      const changed = taskWith();
      Object.assign(changed.run!, patch);
      expect(workspaceAccessQuestion(changed, question())).toBe(false);
    }
    task.turns.push({ ...task.turns[0]!, id: 'newest' });
    expect(workspaceAccessQuestion(task, question())).toBe(false);
  });

  it('requires the current rejected edit and distinguishes tool rules, rejections and historical records', () => {
    const task = taskWith('TOOL_POLICY_DENIED');
    expect(workspaceAccessSource(task)).toEqual({ type: 'denied', id: 'turn' });
    for (const patch of [
      { reason: 'TOOL_RULE_VETO' },
      { reason: 'APPROVAL_DENIED' },
      { call: { name: 'project.read' } },
      { state: 'QUEUED' },
      { historical: true },
      { taskId: 'other' },
      { sourceTurnId: 'previous' },
      { sourceOperationId: 'other' },
      { authorizationVersion: 6 },
      { inputVersion: 2 },
      { contractVersion: 1 },
    ]) {
      const changed = taskWith('TOOL_POLICY_DENIED');
      Object.assign(changed.toolRequests[0]!, patch);
      expect(workspaceAccessSource(changed)).toBeNull();
    }
    task.view.task.status = 'CANCELLED';
    expect(workspaceAccessSource(task)).toBeNull();
  });

  it('routes linked, revoked, isolated and otherwise restricted directories without inferring a grant', () => {
    const task = taskWith();
    expect(workspaceAccessStep(task, null)).toBe('bind');
    task.projectGrant = { state: 'ACTIVE' } as UserTaskView['projectGrant'];
    expect(workspaceAccessStep(task, null)).toBe('enable');
    expect(workspaceAccessStep(task, permission().view)).toBe('ask');
    task.workspace = { state: 'REVOKED' } as UserTaskView['workspace'];
    expect(workspaceAccessStep(task, null)).toBe('revoked');
    task.workspace!.state = 'ACTIVE';
    expect(workspaceAccessStep(task, null)).toBe('isolated');
    task.workspace!.rootPath = 'C:/project';
    expect(workspaceAccessStep(task, null)).toBe('restricted');
    task.projectGrant!.state = 'REVOKED';
    expect(workspaceAccessStep(task, null)).toBe('bind');
  });

  it('opens trusted setup without writing or granting anything on render', () => {
    const task = taskWith('TOOL_POLICY_DENIED');
    const settings = permission();
    const openPanel = vi.fn();
    const perform = vi.fn();
    const props = { task, permission: settings, openPanel, perform, busy: '' };
    const first = renderToStaticMarkup(createElement(WorkspaceAccessPrompt, props));
    expect(first).toContain('查看项目与权限');
    expect(first).toContain('暂不处理');
    expect(first).not.toContain('允许这次操作');
    setInterfaceLanguage('en-US');
    expect(renderToStaticMarkup(createElement(WorkspaceAccessPrompt, props))).toContain(
      'View project and permissions',
    );
    expect(renderToStaticMarkup(createElement(EditQuestionSettings, props))).toContain(
      'Ask each time in read-only mode',
    );
    expect(openPanel).not.toHaveBeenCalled();
    expect(perform).not.toHaveBeenCalled();
  });

  it('changes only an explicitly chosen legacy policy on the matching task and preserves the read-only sandbox', async () => {
    const setPermission = vi.fn(async () => ({}));
    vi.stubGlobal('window', { horae: { setPermission } });
    const settings = permission();
    await allowEditQuestions('other', settings);
    await allowEditQuestions('task', {
      ...settings,
      view: { ...settings.view, sandbox: 'workspace-write' },
    });
    expect(setPermission).not.toHaveBeenCalled();
    await allowEditQuestions('task', settings);
    expect(setPermission.mock.calls).toEqual([
      [
        {
          taskId: 'task',
          expectedRevision: 7,
          sandbox: 'read-only',
          approval: 'ask',
        },
      ],
    ]);
    expect(settings.refresh).toHaveBeenCalledOnce();
  });

  it('shows the exact directory, source explanation and one-time scope with the existing approval controls', () => {
    const task = taskWith();
    task.workspace = {
      taskId: 'task',
      state: 'ACTIVE',
      rootPath: 'C:/project',
      roots: [{ alias: 'root-1', path: 'C:/docs' }],
    } as UserTaskView['workspace'];
    const request = {
      taskId: 'task',
      id: 'approval',
      authorizationVersion: 5,
      descriptor: {
        scopeId: 'root',
        sourceTurnId: 'turn',
        sourceOperationId: 'operation',
        call: {
          name: 'workspace.edit',
          arguments: {
            edits: [
              { op: 'create', path: 'root-1/notes.md', expectedHash: null, content: 'hello' },
            ],
          },
        },
      },
    } as unknown as ApprovalRequest;
    const card = () =>
      renderToStaticMarkup(
        createElement(ApprovalCard, { task, request, busy: false, onDecision: vi.fn() }),
      );
    const markup = card();
    expect(markup).toContain('Save a separate document.');
    expect(markup).toContain('授权仅限这一次');
    expect(markup).toContain('C:/project');
    expect(markup).toContain('C:/docs');
    expect(markup).toContain('root-1/notes.md');
    expect(markup).toContain('允许这次操作');
    expect(markup).toContain('拒绝');
    setInterfaceLanguage('en-US');
    expect(card()).toContain('Permission applies to this action only.');
    task.messages[0]!.internal = true;
    expect(card()).not.toContain('Save a separate document.');
    request.authorizationVersion++;
    expect(card()).not.toContain('C:/docs');
  });
});
