/**
 * Canonical keyboard shortcut labels. The window menu and the settings page both read from here,
 * so a rebinding only has to happen in one place.
 */
export const SHORTCUTS = {
  newChat: 'Ctrl+N',
  settings: 'Ctrl+,',
  search: 'Ctrl+K',
  sidebar: 'Ctrl+Shift+S',
  undo: 'Ctrl+Z',
  redo: 'Ctrl+Y',
  cut: 'Ctrl+X',
  copy: 'Ctrl+C',
  paste: 'Ctrl+V',
  selectAll: 'Ctrl+A',
} as const;

export interface ShortcutGroup {
  title: string;
  items: { label: string; keys: string; note?: string }[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '导航',
    items: [
      { label: '新聊天', keys: SHORTCUTS.newChat },
      { label: '搜索与命令', keys: SHORTCUTS.search },
      { label: '打开设置', keys: SHORTCUTS.settings },
      { label: '显示 / 隐藏侧栏', keys: SHORTCUTS.sidebar },
    ],
  },
  {
    title: '编辑',
    items: [
      { label: '撤销', keys: SHORTCUTS.undo },
      { label: '重做', keys: SHORTCUTS.redo },
      { label: '剪切', keys: SHORTCUTS.cut },
      { label: '复制', keys: SHORTCUTS.copy },
      { label: '粘贴', keys: SHORTCUTS.paste },
      { label: '全选', keys: SHORTCUTS.selectAll },
    ],
  },
  {
    title: '输入',
    items: [
      { label: '发送消息', keys: 'Enter', note: '可在「常规」里改为 Ctrl+Enter' },
      { label: '换行', keys: 'Shift+Enter' },
      { label: '从输入框查看最近工具活动', keys: 'F4', note: '在活动中按 Esc 回到草稿' },
      { label: '关闭菜单或设置', keys: 'Esc' },
    ],
  },
];
