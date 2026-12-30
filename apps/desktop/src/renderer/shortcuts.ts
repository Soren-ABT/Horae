/**
 * Canonical keyboard shortcut labels. The window menu and the settings page both read from here,
 * so a rebinding only has to happen in one place.
 */
export const SHORTCUTS = {
  newChat: 'Ctrl+N',
  settings: 'Ctrl+,',
  search: 'Ctrl+K',
  commands: 'Ctrl+Shift+P',
  shortcuts: 'Ctrl+/',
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
  items: { label: string; keys: string; note?: string; alternative?: string }[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '导航',
    items: [
      { label: '新聊天', keys: SHORTCUTS.newChat },
      { label: '搜索与命令', keys: SHORTCUTS.search },
      { label: '查找操作', keys: SHORTCUTS.commands },
      { label: '键盘快捷键', keys: SHORTCUTS.shortcuts },
      { label: '打开设置', keys: SHORTCUTS.settings },
      { label: '显示 / 隐藏侧栏', keys: SHORTCUTS.sidebar, alternative: 'Ctrl+B' },
      { label: '后退', keys: 'Alt+←' },
      { label: '前进', keys: 'Alt+→' },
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
      {
        label: '输入框操作',
        keys: '/',
        note: '在行首输入 /，用方向键选择并按 Enter，按 Esc 保留原文。',
      },
      { label: '引用资料', keys: '@', note: '在草稿末尾输入 @ 和名称，确认后添加附件。' },
      { label: '引用 Agent 指令', keys: '@#', note: '输入章节名或 ID，确认后插入引用。' },
      { label: '发送消息', keys: 'Enter' },
      { label: '换行', keys: 'Shift+Enter' },
      { label: '从输入框查看最近工具活动', keys: 'F4', note: '在活动中按 Esc 回到草稿' },
      { label: '关闭菜单或设置', keys: 'Esc' },
    ],
  },
  {
    title: '对话工作区',
    items: [
      { label: '文件列表', keys: 'Ctrl+P' },
      { label: '终端', keys: 'Ctrl+`' },
      { label: '侧边聊天', keys: 'Ctrl+Alt+S' },
      { label: '查看本次变更', keys: 'Ctrl+Shift+G' },
      { label: '展开或还原工作面板', keys: 'Ctrl+Shift+F' },
      { label: '新建标签页', keys: 'Ctrl+Shift+B' },
      { label: '上一个工作区标签', keys: 'Ctrl+Shift+Tab' },
      { label: '下一个工作区标签', keys: 'Ctrl+Tab' },
      { label: '关闭当前工作区标签', keys: 'Ctrl+W' },
      { label: '聚焦侧边浏览器地址栏', keys: 'Ctrl+L' },
      { label: '从侧边浏览器新建标签', keys: 'Ctrl+T' },
    ],
  },
];
