import { useEffect } from 'react';
import type { SearchCommand } from './command-registry.js';
import { findWorkspaceTools, type ToolId } from './features/chat/workspace-tools.js';
import { locale, t } from './i18n.js';
import { showTaskHandoff } from './task-mode.js';
import type { TaskPanel } from './task-overview.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { workModeDetails } from './welcome-mode.js';
import { toolIcons } from './workspace-presentation.js';

type Ports = Pick<
  UserWorkspaceController,
  'onCommandsChange' | 'panelNames' | 'commandActions' | 'view'
>;

const taskPanels = new Set<TaskPanel>([
  'context',
  'files',
  'run',
  'evidence',
  'models',
  'agents',
  'reasoning',
  'learning',
]);
const isTaskPanel = (id: ToolId | 'launcher'): id is TaskPanel => taskPanels.has(id as TaskPanel);

export function workspaceCommands({
  panelNames,
  commandActions,
  mode,
}: Pick<Ports, 'panelNames' | 'commandActions'> & {
  mode: Ports['view']['task']['mode'];
}): SearchCommand[] {
  const result: SearchCommand[] = [
    {
      id: 'task-mode-handoff',
      label: t('在当前对话切换工作模式'),
      detail: t('确认交接后才会变更模式。'),
      icon: mode === 'reasoning' ? 'reasoning' : workModeDetails[mode].icon,
      keywords: ['切换模式', '接续', '当前任务', '交接', 'handoff', 'mode', 'change mode', '/mode'],
      invoke: () => showTaskHandoff(commandActions.current),
    },
  ];
  for (const section of findWorkspaceTools('', mode)) {
    for (const tool of section.tools) {
      const id = tool.id === 'new' ? 'launcher' : tool.id;
      const shortcut = id === 'launcher' ? 'Ctrl+Shift+B' : tool.shortcut;
      result.push({
        id: (isTaskPanel(id) ? 'task-panel-' : 'side-panel-') + id,
        label: t(panelNames[id]),
        icon: toolIcons[id],
        ...(shortcut && { shortcut }),
        keywords: [
          section.name,
          t(section.name),
          tool.title,
          t(tool.title),
          tool.id,
          id,
          panelNames[id],
          isTaskPanel(id) ? 'task' : 'sidebar 侧栏',
          ...(tool.keywords ? [tool.keywords, t(tool.keywords)] : []),
          ...(id === 'changes' ? ['diff', '更改'] : []),
        ],
        invoke: () =>
          isTaskPanel(id)
            ? commandActions.current.openPanel(id)
            : commandActions.current.openSide(id),
      });
    }
  }
  return result;
}

export function useWorkspaceCommands({
  onCommandsChange,
  panelNames,
  commandActions,
  view,
}: Ports): void {
  const language = locale();
  useEffect(() => {
    if (!onCommandsChange) return;
    onCommandsChange(workspaceCommands({ panelNames, commandActions, mode: view.task.mode }));
    return () => onCommandsChange([]);
  }, [onCommandsChange, view.task.id, view.task.mode, language, panelNames, commandActions]);
}
