import { t } from './i18n.js';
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
      label: t('新聊天'),
      keywords: ['new', 'chat'],
      shortcut: SHORTCUTS.newChat,
      icon: 'new-chat',
      invoke: () => newChat(),
    },
    {
      id: 'library',
      label: t('打开资料空间'),
      keywords: [t('知识库'), 'library'],
      icon: 'library',
      invoke: () => setScreen('library'),
    },
    {
      id: 'import-knowledge',
      label: t('导入资料'),
      keywords: ['knowledge', 'import'],
      icon: 'import',
      invoke: importLibrary,
    },
    {
      id: 'create-project',
      label: t('创建项目'),
      enabled: !firstSend && !restoringFirstDraft,
      reason: firstSend ? t('先核对原首次提交。') : t('打开项目编辑器'),
      icon: 'folder-add',
      invoke: () => setProjectEditor(null),
    },
    ...(project
      ? [
          {
            id: 'manage-project',
            icon: 'project-files' as const,
            label: t('管理当前项目'),
            keywords: [project.name],
            enabled: !firstSend && !restoringFirstDraft,
            invoke: () => setProjectEditor(project),
          },
        ]
      : []),
    {
      id: 'sidebar',
      label: sidebar ? t('收起会话侧栏') : t('展开会话侧栏'),
      reason: t('切换左侧栏'),
      shortcut: SHORTCUTS.sidebar,
      icon: 'panel-left',
      invoke: () => setSidebar((old) => !old),
    },
    ...settingsGroups.flatMap((group) =>
      group.entries.map((entry) => ({
        id: 'settings-' + entry.id,
        label: t('设置 · {label}', { label: t(entry.label) }),
        keywords: ['settings', t(group.title), entry.label, ...(entry.keywords ?? [])],
        icon: entry.icon,
        invoke: () => openSettings(entry.id),
      })),
    ),
    ...(screen === 'chat' && selected && userTask?.view.task.id === selected ? taskCommands : []),
  ]);
  return searchCommands;
}
