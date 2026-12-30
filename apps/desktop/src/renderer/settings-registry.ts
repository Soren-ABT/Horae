import { t } from './i18n.js';
import type { IconName } from './icons.js';

export type SettingsSection =
  | 'general'
  | 'agentMd'
  | 'globalMemory'
  | 'notifications'
  | 'storage'
  | 'archive'
  | 'shortcuts'
  | 'data'
  | 'import'
  | 'profile'
  | 'appearance'
  | 'usage'
  | 'presets'
  | 'models'
  | 'reasoning'
  | 'browser'
  | 'browserConnections'
  | 'mcp'
  | 'skills'
  | 'about';

export interface SettingsEntry {
  id: SettingsSection;
  label: string;
  description: string;
  icon: IconName;
  /** Row-level terms so search can find "免打扰" inside the notification page. */
  keywords?: string[];
}

export interface SettingsGroup {
  title: string;
  entries: SettingsEntry[];
}

/**
 * Single source of truth for the settings navigation. Adding a page means adding an entry here and
 * wiring the matching component in PersonalSettings; the navigation, search and labels follow.
 */
export const settingsGroups: readonly SettingsGroup[] = [
  {
    title: '个人',
    entries: [
      {
        id: 'general',
        label: '常规',
        description: '启动、默认模式与输入习惯',
        icon: 'sliders',
        keywords: [
          '恢复上次界面',
          '启动',
          '默认工作模式',
          '发送快捷键',
          'Enter',
          '语言',
          '执行权限',
          '权限预设',
          '权限边界',
          '沙箱',
        ],
      },
      {
        id: 'globalMemory',
        label: '全局记忆',
        description: '管理跨会话使用的个人背景与长期偏好',
        icon: 'memory',
        keywords: ['画像', '长期记忆', '偏好', '个人背景', '跨会话', '记住', 'Memory'],
      },
      {
        id: 'agentMd',
        label: 'Agent 指令',
        description: '默认与个人 Markdown 指令',
        icon: 'instructions',
        keywords: ['AgentMD', 'AGENTS.md', '个人指令', '默认指令', 'Markdown', '规则'],
      },
      {
        id: 'notifications',
        label: '通知',
        description: '提醒事件与免打扰时段',
        icon: 'bell',
        keywords: [
          '系统通知',
          '应用内',
          '免打扰',
          '静音',
          '时段',
          '任务完成',
          '等待审批',
          '出错',
          '测试通知',
        ],
      },
      {
        id: 'storage',
        label: '存储',
        description: '数据位置与磁盘占用',
        icon: 'storage',
        keywords: ['占用', '缓存', '清理', '目录', '路径', '磁盘'],
      },
      {
        id: 'archive',
        label: '已归档的聊天',
        description: '搜索、按项目筛选与取消归档',
        icon: 'archive',
        keywords: ['归档', '已归档', '取消归档', '搜索', '项目', '聊天'],
      },
      {
        id: 'shortcuts',
        label: '键盘快捷键',
        description: '全部快捷键一览',
        icon: 'keyboard',
        keywords: ['快捷键', 'Ctrl', '撤销', '搜索', 'hotkeys', 'shortcuts'],
      },
      {
        id: 'data',
        label: '数据管理',
        description: '导出设置、恢复默认与本机目录',
        icon: 'database',
        keywords: ['导出', '备份', '恢复默认', '重置', '数据目录'],
      },
      {
        id: 'import',
        label: '导入',
        description: '资料、PDF 与项目快照',
        icon: 'import',
        keywords: ['导入', '资料', 'PDF', '项目快照', '文件夹'],
      },
      {
        id: 'profile',
        label: '个人资料',
        description: '本地显示名称与头像',
        icon: 'user',
        keywords: ['显示名称', '头像', '昵称'],
      },
      {
        id: 'appearance',
        label: '外观',
        description: '界面风格、颜色模式、字体与字号',
        icon: 'appearance',
        keywords: [
          '缩放',
          '字号',
          '动效',
          '动态效果',
          '界面风格',
          '清透',
          '暖纸',
          '棱镜',
          'Prism',
          '思源黑体',
          'Source Han Sans',
          'Claude',
          'Anthropic',
          '颜色模式',
          '跟随系统',
          '浅色',
          '深色',
          '界面字号',
          '内容字号',
          '内容字体',
          '代码字号',
          '主题',
          '字体',
          '代码',
        ],
      },
      {
        id: 'usage',
        label: '使用情况',
        description: '任务状态与调用记录',
        icon: 'usage',
        keywords: ['任务数', '调用', '统计', '概览'],
      },
      {
        id: 'about',
        label: '关于',
        description: '应用说明、快捷键与运行环境',
        icon: 'info',
        keywords: ['版本', '运行时', 'Electron', '样例'],
      },
    ],
  },
  {
    title: '集成',
    entries: [
      {
        id: 'mcp',
        label: 'MCP 服务',
        description: '论文检索、GitHub 和自定义工具连接',
        icon: 'mcp',
        keywords: [
          'arXiv',
          'OpenAlex',
          'GitHub',
          '科研',
          'stdio',
          'OAuth',
          '授权',
          '工具',
          '对话授权',
          '撤回授权',
          'read_skill',
          'chat access',
          'grant',
          'revoke',
          '插件',
          '扩展',
          'plugins',
          'tools',
          'MCP',
          'integrations',
        ],
      },
      {
        id: 'skills',
        label: '技能',
        description: '查看技能来源，为当前对话选择或停用技能',
        keywords: [
          'skills',
          'SKILL.md',
          '内置技能',
          '项目技能',
          '个人技能',
          '插件技能',
          '激活技能',
          '替换技能',
          '停用技能',
          'activate',
          'replace',
          'disable',
          'IEEE',
          '核对研究证据',
          '验证修复',
        ],
        icon: 'book-open',
      },
      {
        id: 'browser',
        label: '浏览器',
        description: '工作身份、网页、下载与站点权限',
        keywords: ['历史', '密码', '书签', 'WebMCP', '扩展', '摄像头', '批注'],
        icon: 'browser',
      },
      {
        id: 'browserConnections',
        label: '电脑操控',
        description: 'Chrome 和 Edge 浏览器连接',
        keywords: ['Chrome', 'Edge', '浏览器扩展', '共享标签'],
        icon: 'computer',
      },
    ],
  },
  {
    title: '工作配置',
    entries: [
      {
        id: 'reasoning',
        label: '深入推理',
        description: '开启方式与讨论轮数上限',
        icon: 'reasoning',
        keywords: ['自动', '手动', '关闭', '双助手', '讨论', '收敛'],
      },
      {
        id: 'models',
        label: 'API 与模型',
        description: '连接服务，选择聊天模型',
        icon: 'model',
        keywords: ['API', '连接', '凭证', '模型', '参数', '上下文窗口', '256K', '1M', 'token'],
      },
      {
        id: 'presets',
        label: '模型角色池',
        description: '执行者、指挥者与推理资源',
        icon: 'roles',
        keywords: ['角色', '执行者', '指挥者', '推理', '上下文', '语义检索'],
      },
    ],
  },
];

export const settingsLabels = Object.fromEntries(
  settingsGroups.flatMap((group) => group.entries.map((entry) => [entry.id, entry.label])),
) as Record<SettingsSection, string>;

export const settingsIcons = Object.fromEntries(
  settingsGroups.flatMap((group) => group.entries.map((entry) => [entry.id, entry.icon])),
) as Record<SettingsSection, IconName>;

export interface SettingsSearchHit {
  id: SettingsSection;
  groupTitle: string;
  /** Distinct keywords (or the label) that matched the query. */
  matched: string[];
}

/** Row-level search: the label, description, group title and keywords all participate. */
export function searchSettings(query: string): SettingsSearchHit[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits: SettingsSearchHit[] = [];
  for (const group of settingsGroups) {
    for (const entry of group.entries) {
      const haystack = [entry.label, entry.description, group.title, ...(entry.keywords ?? [])]
        .flatMap((label) => [label, t(label)])
        .join(' ')
        .toLocaleLowerCase();
      if (!words.every((word) => haystack.includes(word))) continue;
      const matched = (entry.keywords ?? [])
        .filter((keyword) =>
          words.some(
            (word) =>
              t(keyword).toLocaleLowerCase().includes(word) ||
              keyword.toLocaleLowerCase().includes(word),
          ),
        )
        .slice(0, 4);
      hits.push({
        id: entry.id,
        groupTitle: group.title,
        matched: matched.length > 0 ? matched : [entry.label],
      });
    }
  }
  return hits;
}
