import type { AppController } from './app.js';
import { createCommandRegistry, type SearchCommand } from './command-registry.js';
import { settingsGroups } from './features/settings/registry.js';
import { SHORTCUTS } from './shortcuts.js';
type Ports = Pick<
  AppController,
  | 'newChat'
  | 'setScreen'
  | 'importLibrary'
  | 'firstSend'
  | 'restoringFirstDraft'
  | 'setProjectEditor'
  | 'project'
  | 'sidebar'
  | 'setSidebar'
  | 'openSettings'
  | 'screen'
  | 'selected'
  | 'userTask'
  | 'taskCommands'
>;
export function createAppSearchCommands({
  newChat,
  setScreen,
  importLibrary,
  firstSend,
  restoringFirstDraft,
  setProjectEditor,
  project,
  sidebar,
  setSidebar,
  openSettings,
  screen,
  selected,
  userTask,
  taskCommands,
}: Ports): SearchCommand[] {
  const searchCommands = createCommandRegistry([
    {
      id: 'new-chat',
      label: '新聊天',
      keywords: ['new', 'chat'],
      shortcut: SHORTCUTS.newChat,
      icon: 'compose',
      invoke: () => newChat(),
    },
    {
      id: 'library',
      label: '打开资料空间',
      keywords: ['知识库', 'library'],
      icon: 'copy',
      invoke: () => setScreen('library'),
    },
    {
      id: 'import-knowledge',
      label: '导入资料',
      keywords: ['knowledge', 'import'],
      icon: 'plus',
      invoke: importLibrary,
    },
    {
      id: 'create-project',
      label: '创建项目',
      enabled: !firstSend && !restoringFirstDraft,
      reason: firstSend ? '先核对原首次提交。' : '打开项目编辑器',
      icon: 'folder',
      invoke: () => setProjectEditor(null),
    },
    ...(project
      ? [
          {
            id: 'manage-project',
            label: '管理当前项目',
            keywords: [project.name],
            enabled: !firstSend && !restoringFirstDraft,
            invoke: () => setProjectEditor(project),
          },
        ]
      : []),
    {
      id: 'sidebar',
      label: sidebar ? '收起会话侧栏' : '展开会话侧栏',
      reason: '切换左侧栏',
      shortcut: SHORTCUTS.sidebar,
      icon: 'panel',
      invoke: () => setSidebar((old) => !old),
    },
    ...settingsGroups.flatMap((group) =>
      group.entries.map((entry) => ({
        id: 'settings-' + entry.id,
        label: '设置 · ' + entry.label,
        keywords: ['settings', group.title, ...(entry.keywords ?? [])],
        icon: 'settings' as const,
        invoke: () => openSettings(entry.id),
      })),
    ),
    ...(screen === 'chat' && selected && userTask?.view.task.id === selected ? taskCommands : []),
  ]);
  return searchCommands;
}
