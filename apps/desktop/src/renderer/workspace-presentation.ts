import { fileIcon } from './file-icon.js';
import { t } from './i18n.js';
import type { ChangeSetView } from '../../../../packages/contracts/src/review.js';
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
  TOOL_POLICY_DENIED: '当前权限不允许这次操作。',
  WORKSPACE_ENABLED: '已启用项目编辑，可以继续任务。',
  WORKSPACE_REVOKED: '项目编辑权限已撤销。',
  PROJECT_ACCESS_REVOKED: '项目读取权限已撤销。',
  MODEL_OUTPUT_TRUNCATED: '本次回复达到模型输出上限。',
  MODEL_TOOL_PROTOCOL_ERROR: '这轮回复只给出了工具请求，工具没有执行。',
  MODEL_CONTEXT_WINDOW_EXCEEDED:
    '模型的上下文窗口已满。请减少附带材料，或切换到支持更长上下文的模型。',
  MODEL_REFUSAL: '模型服务拒绝生成本次回复。',
  MODEL_REQUEST_REJECTED: '模型服务已拒绝请求，具体原因见对话中的提示。',
  REASONING_PARTICIPATION_UNCONFIRMED: '旧版会话曾暂停，可以继续发送消息。',
  REASONING_DIALOGUE_REQUEST_IN_TEXT: '旧版会话曾暂停，可以继续发送消息。',
  REVIEW_REMOVED: '会话已恢复，可以继续发送消息。',
  USER_PAUSED: '已按要求暂停，恢复会沿用本次授权。',
  STEP_LIMIT: '本次授权的步数已用完；再次发送会以同样的步数继续。',
  NEEDS_INPUT: '模型需要更多信息；可以补充后提交并推进。',
  USER_INTERRUPTED: '已中止本次释放资格；继续前仍需核对未决执行。',
  USER_INPUT_INTERRUPT: '已请求中断并修改；新输入在安全边界应用。',
  HUMAN_REVIEW_REQUIRED: '旧版答复已保存。',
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
  READ_LOOP_STALLED: '模型反复请求已读过的文件，自动推进已停止。工作区改动已保留，任务尚未交付。',
  EDIT_LOOP_STALLED:
    '编辑发生冲突后，模型再次提交了相同的改动。自动推进已停止，已有改动已保留，任务尚未交付。',
  // Only reachable when the turn produced no text at all; a malformed envelope is
  // shown as a normal answer with a note instead.
  INVALID_PROPOSAL: '本轮没有任何可用输出（模型未返回文本）；诊断原件在消息菜单里。',
  CONTEXT_REFERENCE_INVALID: '历史引用无效，推进已停止。',
  PROCESS_RESTART: '后台已重启；已有进度保留，继续前需显式恢复。',
  TASK_LIMIT: '任务已达到当前支持的轮次或消息上限。',
  EXECUTOR_ERROR: '执行发生异常，请查看运行记录。',
};
export type WorkspaceToolTab = TaskPanel | 'launcher' | 'public' | SideTab;
export type WorkspaceFileTab = {
  path: string;
  revisionHash: string;
  parentRevisionHash: string | null;
  sequence?: number;
  revisionCount?: number | undefined;
};
export type WorkspacePageTab = { pageId: string; url: string; title: string };
export type WorkspacePaperTab = { searchId: string; title: string };
export type WorkspaceTab =
  | WorkspaceToolTab
  | WorkspaceFileTab
  | WorkspacePageTab
  | WorkspacePaperTab
  | { changes: ChangeSetView };

export function fileTabForChange(
  path: string,
  change: Omit<WorkspaceFileTab, 'path'>,
): WorkspaceFileTab {
  return {
    path,
    revisionHash: change.revisionHash,
    parentRevisionHash: change.parentRevisionHash,
    ...(change.revisionCount && change.revisionCount > 1
      ? { revisionCount: change.revisionCount }
      : {}),
    ...(change.sequence !== undefined ? { sequence: change.sequence } : {}),
  };
}

export function workspaceTabId(tab: WorkspaceTab): string {
  if (typeof tab === 'string') return tab;
  if ('changes' in tab)
    return 'changes:' + tab.changes.revisionHash + ':' + tab.changes.parentRevisionHash;
  if ('searchId' in tab) return 'papers:' + tab.searchId;
  return 'pageId' in tab
    ? 'page:' + tab.pageId
    : `file:${tab.revisionHash}:${tab.revisionCount ? tab.parentRevisionHash + ':' : ''}${encodeURIComponent(tab.path)}`;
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
  documents: '文档预览',
  latex: 'LaTeX 工作台',
};

export const toolIcons = {
  run: 'history',
  files: 'project-files',
  evidence: 'evidence',
  reasoning: 'reasoning',
  context: 'shield',
  models: 'model',
  agents: 'cluster',
  learning: 'notebook',
  public: 'file-text',
  launcher: 'plus',
  changes: 'diff',
  explorer: 'file-tree',
  subagents: 'agent',
  plan: 'plan',
  sources: 'link',
  terminal: 'terminal',
  sidechat: 'side-chat',
  documents: 'document-preview',
  latex: 'latex',
} as const satisfies Record<WorkspaceToolTab, IconName>;

export function describeWorkspaceTabs(tabs: WorkspaceTab[]) {
  const files = tabs.filter(
    (tab): tab is WorkspaceFileTab => typeof tab !== 'string' && 'path' in tab,
  );
  return tabs.map((tab) => {
    const id = workspaceTabId(tab);
    if (typeof tab === 'string') {
      return { id, tab, title: t(workspacePanelNames[tab]), icon: toolIcons[tab] };
    }
    if ('changes' in tab) {
      const version = t('版本 {version}', { version: tab.changes.sequence });
      const multiple = tabs.some(
        (other) => other !== tab && typeof other === 'object' && 'changes' in other,
      );
      return {
        id,
        tab,
        title: multiple ? t('本轮修改') + ' · ' + version : t('本轮修改'),
        tooltip: version,
        icon: toolIcons.changes,
      };
    }
    if ('searchId' in tab)
      return { id, tab, title: tab.title, tooltip: tab.title, icon: 'research' as const };
    if ('pageId' in tab) {
      const title =
        tab.title || (tab.url ? new URL(tab.url).host : t(workspacePanelNames.launcher));
      return { id, tab, title, tooltip: tab.url || title, icon: 'globe' as const };
    }
    const name = tab.path.split('/').at(-1) || tab.path;
    const sameName = files.some(
      (other) => other.path !== tab.path && other.path.split('/').at(-1) === name,
    );
    const samePath = files.some((other) => other !== tab && other.path === tab.path);
    const end = tab.revisionHash.slice(0, 8);
    const revision =
      tab.revisionCount && tab.parentRevisionHash
        ? tab.parentRevisionHash.slice(0, 8) + '…' + end
        : end;
    const title = (sameName ? tab.path : name) + (samePath ? ` · ${revision}` : '');
    return { id, tab, title, tooltip: `${tab.path} · ${revision}`, icon: fileIcon(name) };
  });
}
