import { toolIcons } from '../../workspace-presentation.js';
import { t } from '../../i18n.js';
import type { IconName } from '../../icons.js';
import type { Mode } from '../../../shared/types.js';

export type MainToolId = 'explorer' | 'terminal' | 'sidechat' | 'new' | 'documents' | 'latex';
type Tool<Id extends string> = {
  id: Id;
  icon: IconName;
  title: string;
  shortcut?: string;
  keywords?: string;
};

export const mainTools: Tool<MainToolId>[] = [
  {
    id: 'explorer',
    icon: toolIcons.explorer,
    title: '文件',
    shortcut: 'Ctrl+P',
    keywords: '目录 项目 文件夹',
  },
  {
    id: 'terminal',
    icon: toolIcons.terminal,
    title: '终端',
    shortcut: 'Ctrl+`',
    keywords: '命令行 shell powershell',
  },
  { id: 'documents', icon: toolIcons.documents, title: '文档预览', keywords: 'pdf word 阅读' },
  {
    id: 'sidechat',
    icon: toolIcons.sidechat,
    title: '侧边聊天',
    shortcut: 'Ctrl+Alt+S',
    keywords: '侧聊 分支',
  },
  { id: 'latex', icon: toolIcons.latex, title: 'LaTeX 工作台', keywords: '排版 编译' },
  { id: 'new', icon: 'browser', title: '新建页面', keywords: '浏览器 网页 网址' },
];

export const taskTools = [
  { id: 'plan', icon: toolIcons.plan, title: '计划', keywords: '待办 任务' },
  { id: 'run', icon: toolIcons.run, title: '运行记录', keywords: '日志 历史 执行' },
  { id: 'subagents', icon: toolIcons.subagents, title: '子智能体', keywords: '子代理 委派' },
  { id: 'sources', icon: toolIcons.sources, title: '来源', keywords: '引用 附件 资料' },
  { id: 'changes', icon: toolIcons.changes, title: '查看本次变更', keywords: '差异 对比 撤销' },
] as const satisfies readonly Tool<string>[];

const advancedTools = [
  { id: 'files', icon: toolIcons.files, title: '文件与修改' },
  { id: 'models', icon: toolIcons.models, title: '模型与协作' },
  { id: 'agents', icon: toolIcons.agents, title: 'Agent 集群' },
  { id: 'reasoning', icon: toolIcons.reasoning, title: '深入推理' },
  { id: 'context', icon: toolIcons.context, title: '上下文与权限', keywords: '批准 授权 工具规则' },
  { id: 'evidence', icon: toolIcons.evidence, title: '证据与验收' },
  { id: 'learning', icon: toolIcons.learning, title: '经验与策略' },
] as const satisfies readonly Tool<string>[];

export type ToolId =
  MainToolId | (typeof taskTools)[number]['id'] | (typeof advancedTools)[number]['id'];

const researchTools = {
  mainTools: [
    ...mainTools.filter(({ id }) => id === 'documents' || id === 'latex'),
    ...mainTools.filter(({ id }) => id !== 'documents' && id !== 'latex'),
  ],
  taskTools: [
    ...taskTools.filter(({ id }) => id === 'sources'),
    ...advancedTools.filter(({ id }) => id === 'evidence'),
    ...taskTools.filter(({ id }) => id !== 'sources'),
  ],
};

export function preferredTools(mode: Mode) {
  return mode === 'research' ? researchTools : { mainTools, taskTools };
}

const sections: { name: string; tools: readonly Tool<ToolId>[] }[] = [
  { name: '工作区', tools: mainTools },
  { name: '当前任务', tools: taskTools },
  { name: '管理与协作', tools: advancedTools },
];

export function findWorkspaceTools(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return sections
    .map(({ name, tools }) => ({
      name,
      tools: tools.filter((tool) => {
        const content = [
          tool.title,
          t(tool.title),
          tool.id,
          tool.shortcut,
          tool.keywords,
          tool.keywords && t(tool.keywords),
        ]
          .join(' ')
          .toLowerCase();
        return words.every((word) => content.includes(word));
      }),
    }))
    .filter((section) => section.tools.length > 0);
}
