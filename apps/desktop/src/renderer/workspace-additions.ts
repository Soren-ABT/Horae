import { attachmentActions } from './attachments-ui.js';
import type { UserWorkspaceController } from './user-workspace.js';
import type { ComposerEntry } from './features/chat/composer-controls.js';
import { composerIntegrations } from './features/chat/composer-integrations.js';
import { t } from './i18n.js';
import { findWorkspaceTools } from './features/chat/workspace-tools.js';
import { showTaskHandoff } from './task-mode.js';

type Ports = Pick<
  UserWorkspaceController,
  | 'attachments'
  | 'cancelled'
  | 'openResources'
  | 'setHandoffOpen'
  | 'showWorkspaceTab'
  | 'reasoning'
  | 'isPending'
  | 'taskResources'
  | 'reasoningPolicy'
  | 'openPanel'
  | 'openSettings'
>;

/** Both the plus button and slash completion use exactly the same task-scoped callbacks. */
export function workspaceAdditions(props: Ports, goalMenu: ComposerEntry[]): ComposerEntry[] {
  return [
    ...(!props.cancelled ? attachmentActions(props.attachments) : []),
    ...goalMenu.map((item) => ({ ...item, command: 'goal' })),
    {
      command: 'mode',
      label: t('在当前对话切换工作模式'),
      description: t('确认交接后才会变更模式。'),
      icon: 'compose',
      action: () => showTaskHandoff(props),
    },
    {
      command: 'constraints',
      label: t('目标与硬约束'),
      description: t('随每轮重新构建的任务要求'),
      icon: 'target',
      action: props.openResources,
    },
    {
      command: 'plan',
      label: t('计划'),
      description: t('查看当前计划和待办'),
      icon: 'plan',
      action: () => props.showWorkspaceTab('plan'),
    },
    {
      command: 'reason',
      label: t('深入推理'),
      description: t('选择独立求解或双助手讨论'),
      icon: 'reasoning',
      dividerAfter: true,
      disabled: props.cancelled || !!props.reasoning.pending || props.isPending('reasoning-start'),
      action: () => {
        props.reasoning.setSelection({ ...props.reasoning.selection, enabled: true });
        if (
          !props.taskResources?.pools.some((p) => p.role === 'REASONING' && p.members.length) ||
          props.reasoningPolicy.data?.policy.mode === 'OFF'
        )
          props.openPanel('reasoning');
        else document.getElementById('followup-message')?.focus();
      },
    },
    {
      command: 'files',
      label: t('文件与工作副本'),
      description: t('查看获准项目、修改和工具'),
      icon: 'project-files',
      action: () => props.openPanel('files'),
    },
    {
      command: 'context',
      label: t('资料与上下文'),
      description: t('知识库、来源与任务约束'),
      icon: 'context',
      action: props.openResources,
      dividerAfter: true,
    },
    ...composerIntegrations(props.openSettings),
  ];
}

/** Additional paths open a workspace view without expanding the plus menu. */
export function workspaceSlashActions(
  props: Pick<UserWorkspaceController, 'task' | 'showWorkspaceTab' | 'openPanel'>,
  additions: ComposerEntry[],
) {
  const result = [...additions];
  for (const group of findWorkspaceTools('', props.task.view.task.mode)) {
    for (const { id, title, icon, shortcut } of group.tools) {
      if (
        id === 'plan' ||
        id === 'context' ||
        id === 'files' ||
        id === 'models' ||
        id === 'reasoning' ||
        id === 'new'
      )
        continue;
      result.push({
        command: id,
        label: t(title),
        description: shortcut ? t('工作面板') + ' · ' + shortcut : t('打开工作面板'),
        icon,
        action: () =>
          id === 'evidence' || id === 'run' || id === 'agents' || id === 'learning'
            ? props.openPanel(id)
            : props.showWorkspaceTab(id),
      });
    }
  }
  return result;
}
