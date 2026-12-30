import type { ClusterScope } from '../../../../../../packages/contracts/src/cluster.js';

export type SideTab =
  | 'changes'
  | 'explorer'
  | 'plan'
  | 'subagents'
  | 'sources'
  | 'terminal'
  | 'sidechat'
  | 'documents'
  | 'latex';

export type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;

export const SIDE_TAB_TITLE: Record<SideTab, string> = {
  changes: '变更',
  explorer: '文件',
  plan: '计划',
  subagents: '子智能体',
  sources: '来源',
  terminal: '终端',
  sidechat: '侧边聊天',
  documents: '文档预览',
  latex: 'LaTeX 工作台',
};

export const statusCopy: Record<ClusterScope['state'], string> = {
  READY: '就绪',
  RUNNING: '进行中',
  WAITING: '等待',
  PAUSED: '已暂停',
  CANDIDATE: '候选待汇合',
  FAILED: '失败',
  CANCELLED: '已取消',
  CLOSED: '已完成',
  BLOCKED: '受阻',
};
