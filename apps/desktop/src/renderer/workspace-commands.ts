import { toolIcons } from './workspace-presentation.js';
import { locale, t } from './i18n.js';
import { useEffect } from 'react';
import { type SideTab } from './features/chat/side-panel.js';
import type { UserWorkspaceController } from './user-workspace.js';
type Ports = Pick<
  UserWorkspaceController,
  'onCommandsChange' | 'panelNames' | 'commandActions' | 'view' | 'candidate'
>;
export function useWorkspaceCommands({
  onCommandsChange,
  panelNames,
  commandActions,
  view,
  candidate,
}: Ports): void {
  const language = locale();
  useEffect(() => {
    if (!onCommandsChange) return;
    const panels = [
      'context',
      'files',
      'run',
      'evidence',
      'models',
      'agents',
      'reasoning',
      'learning',
    ] as const;
    const sidePanels: Array<{ id: SideTab; keywords: string[] }> = [
      { id: 'changes', keywords: ['侧栏', '更改', 'diff'] },
      { id: 'explorer', keywords: ['侧栏', '文件', '目录'] },
      { id: 'subagents', keywords: ['侧栏', '子智能体', 'agent'] },
      { id: 'plan', keywords: ['侧栏', '计划'] },
      { id: 'sources', keywords: ['侧栏', '来源'] },
    ];
    onCommandsChange([
      ...panels.map((name) => ({
        id: 'task-panel-' + name,
        label: t(panelNames[name]),
        icon: toolIcons[name],
        keywords: ['当前任务', 'task', name, panelNames[name]],
        invoke: () => commandActions.current.openPanel(name),
      })),
      ...sidePanels.map((item) => ({
        id: 'side-panel-' + item.id,
        label: t(panelNames[item.id]),
        icon: toolIcons[item.id],
        keywords: [...item.keywords, 'sidebar', item.id, panelNames[item.id]],
        invoke: () => commandActions.current.openSide(item.id),
      })),
    ]);
    return () => onCommandsChange([]);
  }, [onCommandsChange, view.task.id, !!candidate, language, panelNames, commandActions]);
}
