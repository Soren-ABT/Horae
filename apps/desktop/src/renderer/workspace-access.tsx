import { useEffect, useState } from 'react';
import type { PermissionStateView } from '../../../../packages/contracts/src/sandbox.js';
import type {
  UserQuestionView,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import { t } from './i18n.js';
import type { UserWorkspaceController } from './user-workspace.js';

type Permission = UserWorkspaceController['permission'];
type AccessProps = Pick<UserWorkspaceController, 'task' | 'permission' | 'busy' | 'perform'>;

// A question is an invitation to inspect local controls, never permission to
// write. The actor's question id is the issuing turn id. A later unstructured
// question can leave an older structured question in the store.
export function workspaceAccessSource(task: UserTaskView) {
  const current = task.view.task;
  const run = task.run;
  if (
    !run ||
    run.state !== 'STOPPED' ||
    run.taskId !== current.id ||
    run.inputVersion !== current.inputVersion ||
    run.contractVersion !== current.contractVersion ||
    ['ACCEPTED', 'CANCELLED'].includes(current.status) ||
    !['NEEDS_INPUT', 'TOOL_POLICY_DENIED'].includes(run.reason ?? '')
  )
    return null;
  const turn = task.turns.findLast(
    (item) =>
      item.runId === run.id &&
      item.taskId === current.id &&
      !item.reasoning &&
      !item.reasoningAdvisory,
  );
  if (
    !turn ||
    turn.status !== 'SETTLED' ||
    turn.inputVersion !== current.inputVersion ||
    turn.contractVersion !== current.contractVersion
  )
    return null;
  if (run.reason === 'NEEDS_INPUT') {
    // A kernel delivery check can ask after plain prose or a candidate.
    // Preserve the original proposal kind and match the resulting message
    // to this operation. Neither its text nor an option label is authority.
    const last = task.messages.at(-1);
    const kernelQuestion =
      (turn.proposalKind === null || turn.proposalKind === 'candidate') &&
      last?.kind === 'needs_input' &&
      last.role === 'assistant' &&
      !last.internal &&
      !last.reasoningWorkUnitId &&
      last.taskId === current.id &&
      last.turnId === turn.id &&
      last.operationId === turn.operationId &&
      last.inputVersion === current.inputVersion &&
      last.contractVersion === current.contractVersion;
    return current.stopReason === 'NEEDS_INPUT' &&
      (turn.proposalKind === 'needs_input' || kernelQuestion)
      ? { type: 'question' as const, id: turn.id }
      : null;
  }
  const request = task.toolRequests.at(-1);
  if (
    !request ||
    request.taskId !== current.id ||
    request.historical ||
    request.sourceTurnId !== turn.id ||
    request.sourceOperationId !== turn.operationId ||
    request.inputVersion !== current.inputVersion ||
    request.contractVersion !== current.contractVersion ||
    request.authorizationVersion !== current.authorizationVersion ||
    request.call.name !== 'workspace.edit' ||
    request.state !== 'FAILED' ||
    request.reason !== 'TOOL_POLICY_DENIED'
  )
    return null;
  return { type: 'denied' as const, id: turn.id };
}

export function workspaceAccessQuestion(task: UserTaskView, question: UserQuestionView | null) {
  const source = workspaceAccessSource(task);
  return (
    source?.type === 'question' &&
    question?.taskId === task.view.task.id &&
    question.questionId === source.id &&
    question.question.options.some((option) => option.id === 'workspace_access')
  );
}

function needsAsking(taskId: string, view: PermissionStateView | null) {
  return view?.taskId === taskId && view.sandbox === 'read-only' && view.approval === 'never';
}

export function workspaceAccessStep(task: UserTaskView, permission: PermissionStateView | null) {
  if (task.projectGrant?.state !== 'ACTIVE') return 'bind';
  if (task.workspace?.state === 'ACTIVE' && !task.workspace.rootPath) return 'isolated';
  if (needsAsking(task.view.task.id, permission)) return 'ask';
  if (task.workspace?.state === 'REVOKED') return 'revoked';
  if (!task.workspace && task.allowedActions.enableWorkspace) return 'enable';
  // A policy denial can also be due to a role or a tool restriction.
  // Rebinding a directory cannot fix it.
  return 'restricted';
}

const explanations = {
  bind: '保存文件需要项目目录。请先选择目录并绑定只读快照，再单独启用编辑。',
  isolated: '当前修改只保存在工作副本中。要保存到本机，请重新选择项目目录。',
  ask: '当前设置为只读且不询问。可以保留只读限制，允许逐次申请修改。',
  revoked: '项目编辑权限已撤销。请核对目录，再决定是否重新启用编辑。',
  enable: '项目已绑定。保存文件前，请核对目录并启用项目编辑。',
  restricted: '这次修改未获授权。请检查工具规则和当前任务的权限范围。',
};

export function WorkspaceAccessPrompt({
  task,
  permission,
  openPanel,
  busy,
}: Pick<UserWorkspaceController, 'task' | 'permission' | 'openPanel' | 'busy'>) {
  const source = workspaceAccessSource(task);
  const taskId = task.view.task.id;
  const questionId = source?.type === 'question' ? source.id : null;
  const [question, setQuestion] = useState<UserQuestionView | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (!questionId) return;
    let current = true;
    void window.horae.getUserQuestion({ taskId }).then(
      (value) => {
        if (current) setQuestion(value);
      },
      () => {
        if (current) setQuestion(null);
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, questionId, task.view.task.revision]);
  if (
    !source ||
    source.id === dismissed ||
    (source.type === 'question' && !workspaceAccessQuestion(task, question))
  )
    return null;
  const step = workspaceAccessStep(task, permission.view);
  return (
    <section className="approval-card" aria-label={t('项目编辑权限')}>
      <div className="approval-card-heading">
        <strong>{t('项目编辑权限')}</strong>
        {task.projectSnapshot && <small dir="auto">{task.projectSnapshot.label}</small>}
      </div>
      <span>{t(explanations[step])}</span>
      <small>{t('更改权限后可继续原任务。不会重放之前的操作。')}</small>
      <footer>
        <button
          type="button"
          className="primary-button"
          disabled={!!busy}
          onClick={() => openPanel(step === 'restricted' ? 'context' : 'files')}
        >
          {step === 'restricted' ? t('查看权限与规则') : t('查看项目与权限')}
        </button>
        <button type="button" className="text-button" onClick={() => setDismissed(source.id)}>
          {t('暂不处理')}
        </button>
      </footer>
    </section>
  );
}

export async function allowEditQuestions(taskId: string, permission: Permission) {
  const { view } = permission;
  if (!view || !needsAsking(taskId, view)) return;
  // The named "ask" preset grants workspace-write. Change only the approval
  // setting on this legacy read-only task instead.
  await window.horae.setPermission({
    taskId,
    expectedRevision: view.revision,
    sandbox: 'read-only',
    approval: 'ask',
  });
  await permission.refresh();
}

export function EditQuestionSettings({ task, permission, perform, busy }: AccessProps) {
  const { id, status } = task.view.task;
  if (!needsAsking(id, permission.view) || ['ACCEPTED', 'CANCELLED'].includes(status)) return null;
  return (
    <div className="project-note">
      <p>{t(explanations.ask)}</p>
      <button
        type="button"
        className="text-button"
        disabled={!!busy}
        onClick={() => void perform('permission-preset', () => allowEditQuestions(id, permission))}
      >
        {t('只读模式下逐次询问')}
      </button>
    </div>
  );
}
