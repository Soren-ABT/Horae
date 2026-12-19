import { t } from './i18n.js';
import type { AppController } from './app.js';
import { type WindowMenuItem } from './desktop-titlebar.js';
import { SHORTCUTS } from './shortcuts.js';
type Ports = Pick<
  AppController,
  | 'setError'
  | 'newChat'
  | 'firstSend'
  | 'restoringFirstDraft'
  | 'setProjectEditor'
  | 'setScreen'
  | 'showArchived'
  | 'setShowArchived'
  | 'setRecentOpen'
  | 'openSettings'
  | 'perform'
  | 'refresh'
  | 'isPending'
  | 'sidebar'
  | 'setSidebar'
  | 'setSearchOpen'
  | 'screen'
  | 'selected'
  | 'userTask'
  | 'taskCommands'
>;
export function createAppWindowMenus({
  setError,
  newChat,
  firstSend,
  restoringFirstDraft,
  setProjectEditor,
  setScreen,
  showArchived,
  setShowArchived,
  setRecentOpen,
  openSettings,
  perform,
  refresh,
  isPending,
  sidebar,
  setSidebar,
  setSearchOpen,
  screen,
  selected,
  userTask,
  taskCommands,
}: Ports): Array<{ label: string; items: WindowMenuItem[] }> {
  const edit = (action: Parameters<typeof window.horae.windowEdit>[0]['action']) => {
    void window.horae.windowEdit({ action }).catch((failure) => setError(String(failure)));
  };
  const zoom = (action: 'in' | 'out' | 'reset') => {
    void window.horae.windowZoom({ action }).catch((failure) => setError(String(failure)));
  };
  const windowMenus: Array<{ label: string; items: WindowMenuItem[] }> = [
    {
      label: t('文件'),
      items: [
        {
          id: 'new-chat',
          label: t('新聊天'),
          shortcut: SHORTCUTS.newChat,
          invoke: () => newChat(),
        },
        {
          id: 'create-project',
          label: t('新建项目…'),
          enabled: !firstSend && !restoringFirstDraft,
          invoke: () => setProjectEditor(null),
        },
        { id: 'library', label: t('资料空间'), invoke: () => setScreen('library') },
        {
          id: 'archives',
          label: showArchived ? t('查看最近聊天') : t('查看归档聊天'),
          invoke: () => {
            setShowArchived((value) => !value);
            setRecentOpen(true);
            setScreen('chat');
          },
        },
        {
          id: 'settings',
          label: t('设置…'),
          shortcut: SHORTCUTS.settings,
          divider: true,
          invoke: () => openSettings('presets'),
        },
        { id: 'refresh', label: t('刷新状态'), invoke: () => void perform('refresh', refresh) },
        {
          id: 'close',
          label: t('关闭窗口，保留后台'),
          divider: true,
          invoke: () => void window.horae.closeWindow(),
        },
        {
          id: 'exit',
          label: t('停止后台并退出'),
          enabled: !isPending('shutdown'),
          invoke: () => void perform('shutdown', () => window.horae.shutdownAndExit()),
        },
      ],
    },
    {
      label: t('编辑'),
      items: [
        { id: 'undo', label: t('撤销'), shortcut: SHORTCUTS.undo, invoke: () => edit('undo') },
        { id: 'redo', label: t('重做'), shortcut: SHORTCUTS.redo, invoke: () => edit('redo') },
        {
          id: 'cut',
          label: t('剪切'),
          shortcut: SHORTCUTS.cut,
          divider: true,
          invoke: () => edit('cut'),
        },
        { id: 'copy', label: t('复制'), shortcut: SHORTCUTS.copy, invoke: () => edit('copy') },
        { id: 'paste', label: t('粘贴'), shortcut: SHORTCUTS.paste, invoke: () => edit('paste') },
        {
          id: 'selectAll',
          label: t('全部'),
          shortcut: SHORTCUTS.selectAll,
          divider: true,
          invoke: () => edit('selectAll'),
        },
      ],
    },
    {
      label: t('视图'),
      items: [
        {
          id: 'sidebar',
          label: sidebar ? t('隐藏左侧栏') : t('显示左侧栏'),
          shortcut: SHORTCUTS.sidebar,
          checked: sidebar,
          invoke: () => setSidebar((value) => !value),
        },
        {
          id: 'search',
          label: t('搜索与命令'),
          shortcut: SHORTCUTS.search,
          invoke: () => setSearchOpen(true),
        },
        ...(screen === 'chat' && selected && userTask?.view.task.id === selected
          ? taskCommands
              .filter((command) => command.id.startsWith('task-panel-'))
              .map((command, index) => ({
                id: command.id,
                label: command.label,
                divider: index === 0,
                invoke: command.invoke,
              }))
          : []),
        { id: 'zoom-in', label: t('放大'), divider: true, invoke: () => zoom('in') },
        { id: 'zoom-out', label: t('缩小'), invoke: () => zoom('out') },
        { id: 'zoom-reset', label: t('实际大小'), invoke: () => zoom('reset') },
      ],
    },
    {
      label: t('帮助'),
      items: [
        { id: 'about', label: t('关于 Horae'), invoke: () => openSettings('about') },
        { id: 'usage', label: t('使用情况'), invoke: () => openSettings('usage') },
        {
          id: 'models',
          label: t('API 与模型'),
          divider: true,
          invoke: () => openSettings('models'),
        },
      ],
    },
  ];
  return windowMenus;
}
