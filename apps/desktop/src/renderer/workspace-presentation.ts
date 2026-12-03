import type { SideTab } from './features/chat/side-panel.js';
import type { IconName } from './icons.js';
import type { TaskPanel } from './task-overview.js';
export const runStates = {
  ACTIVE: '正在推进',
  PAUSING: '等待当前调用结束后暂停',
  PAUSED: '已暂停',
  STOPPED: '本次推进已停止',
};
export const stopReasons: Record<string, string> = {
  REASONING_PARTICIPATION_UNCONFIRMED:
    '主模型两次声称两位助手参与核对，但没有对应的讨论记录。本轮已暂停，尚未发布答复。',
  REASONING_DIALOGUE_REQUEST_IN_TEXT:
    '模型把讨论请求写进了正文。两位助手尚未收到请求，继续后可以重试。',
  USER_PAUSED: '已按要求暂停，恢复会沿用本次授权。',
  STEP_LIMIT: '本次授权的步数已用完；再次发送会以同样的步数继续。',
  NEEDS_INPUT: '模型需要更多信息；可以补充后提交并推进。',
  USER_INTERRUPTED: '已中止本次释放资格；继续前仍需核对未决执行。',
  USER_INPUT_INTERRUPT: '已请求中断并修改；新输入在安全边界应用。',
  HUMAN_REVIEW_REQUIRED: '候选结果已保存，等待你的审阅。',
  REASONING_REPORT_OUTPUT_RETRY: '讨论报告已保存，主对话正在重写一份较短的答复。',
  REASONING_REPORT_USE_REQUIRED: '本轮答复尚未确认采用这份讨论报告。',
  REASONING_REPORT_RECEIPT_LIMIT: '主对话重试后仍未确认采用报告，已暂停。讨论报告已保存。',
  REASONING_REPORT_OUTPUT_LIMIT: '主对话再次达到输出上限，已暂停。讨论报告已保存。',
  UNKNOWN_EFFECT_OR_BILL: '调用结果尚未确认；先恢复本地对账。',
  COST_BOUND_EXCEEDED: '调用超出已声明的执行上限，自动推进已停止。',
  BUDGET_EXHAUSTED: '内部可用额度不足，后续派发已停止。',
  // The breaker now fires at 12 and leaves the task READY, so the copy says what
  // actually happened instead of implying the run was killed.
  REPEATED_PROPOSAL: '连续 12 次提交了同一份提案，推进已暂停；补充方向后可以继续。',
  // Only reachable when the turn produced no text at all; a malformed envelope is
  // shown as a normal answer with a note instead.
  INVALID_PROPOSAL: '本轮没有任何可用输出（模型未返回文本）；诊断原件在消息菜单里。',
  CONTEXT_REFERENCE_INVALID: '历史引用无效，推进已停止。',
  PROCESS_RESTART: '后台已重启；已有进度保留，继续前需显式恢复。',
  TASK_LIMIT: '任务已达到当前支持的轮次或消息上限。',
  EXECUTOR_ERROR: '执行发生异常，请查看运行记录。',
  COLLABORATION_CONFIGURED: '审阅配置已保存，选择推进方式后再开始调用。',
  COLLABORATION_DISABLED: '已关闭额外审阅，历史审阅记录保留。',
  COLLABORATION_BUDGET_PROTECTED: '剩余额度需保留给后续审阅与修订，当前阶段已停止。',
  COLLABORATION_PROTOCOL_ERROR: '审阅产物的候选引用或批判回应不匹配，已停止推进。',
};
export type WorkspaceToolTab = TaskPanel | 'launcher' | 'public' | SideTab;
export type WorkspaceFileTab = {
  path: string;
  revisionHash: string;
  parentRevisionHash: string | null;
  sequence?: number;
};
export type WorkspacePageTab = { pageId: string; url: string; title: string };
export type WorkspaceTab = WorkspaceToolTab | WorkspaceFileTab | WorkspacePageTab;

export function fileTabForChange(
  path: string,
  change: Omit<WorkspaceFileTab, 'path'>,
): WorkspaceFileTab {
  return {
    path,
    revisionHash: change.revisionHash,
    parentRevisionHash: change.parentRevisionHash,
    ...(change.sequence !== undefined ? { sequence: change.sequence } : {}),
  };
}

export function workspaceTabId(tab: WorkspaceTab): string {
  if (typeof tab === 'string') return tab;
  return 'pageId' in tab
    ? 'page:' + tab.pageId
    : `file:${tab.revisionHash}:${encodeURIComponent(tab.path)}`;
}

export const workspacePanelNames = {
  learning: '经验与策略',
  context: '上下文与权限',
  files: '文件与修改',
  run: '运行记录',
  evidence: '证据与验收',
  models: '模型与协作',
  agents: 'Agent 集群',
  reasoning: '深入推理',
  launcher: '新标签页',
  public: '保存的公开内容',
  changes: '变更',
  explorer: '文件',
  plan: '计划',
  subagents: '子智能体',
  sources: '来源',
  terminal: '终端',
  sidechat: '侧边聊天',
};

const toolIcons: Partial<Record<WorkspaceToolTab, IconName>> = {
  launcher: 'globe',
  changes: 'file-plus',
  explorer: 'folder',
  subagents: 'cluster',
  plan: 'lamp',
  sources: 'link',
  terminal: 'terminal',
  sidechat: 'side-chat',
};

export function describeWorkspaceTabs(tabs: WorkspaceTab[]) {
  const files = tabs.filter(
    (tab): tab is WorkspaceFileTab => typeof tab !== 'string' && 'path' in tab,
  );
  return tabs.map((tab) => {
    const id = workspaceTabId(tab);
    if (typeof tab === 'string') {
      return { id, tab, title: workspacePanelNames[tab], icon: toolIcons[tab] ?? 'compose' };
    }
    if ('pageId' in tab) {
      const title = tab.title || (tab.url ? new URL(tab.url).host : workspacePanelNames.launcher);
      return { id, tab, title, tooltip: tab.url || title, icon: 'globe' as const };
    }
    const name = tab.path.split('/').at(-1) || tab.path;
    const sameName = files.some(
      (other) => other.path !== tab.path && other.path.split('/').at(-1) === name,
    );
    const samePath = files.some((other) => other !== tab && other.path === tab.path);
    const revision = tab.revisionHash.slice(0, 8);
    const title = (sameName ? tab.path : name) + (samePath ? ` · ${revision}` : '');
    return { id, tab, title, tooltip: `${tab.path} · ${revision}`, icon: 'file' as const };
  });
}
