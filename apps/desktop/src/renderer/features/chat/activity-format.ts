import { t } from '../../i18n.js';
import type { IconName } from '../../icons.js';
import type { ApprovalRequest } from '../../../../../../packages/contracts/src/approval.js';
import type {
  ActivityEntry,
  ActivityFile,
  ActivityKind,
  ActivityPendingState,
  ActivityStatus,
} from '../../../../../../packages/contracts/src/activity.js';

/**
 * Wording and grouping for executed-tool rows.
 *
 * Kept free of React and CSS so the transcript can import it and a unit test can
 * load it without a bundler. No row is invented, and a field the record does not carry
 * (a duration, a line count) stays empty instead of becoming a plausible number.
 */

type DisplayState = ActivityPendingState | 'WAITING_APPROVAL';
type TranscriptActivity = ActivityEntry & { waitingForApproval?: true };

// A pending approval holds one exact tool request in the queue. Other calls in
// that turn, and follow-up messages queued by the user, are still ordinary work.
export function withApprovalStatus(
  entries: readonly ActivityEntry[],
  approvals: readonly ApprovalRequest[] = [],
): readonly TranscriptActivity[] {
  const pending = new Map(
    approvals.filter((a) => a.status === 'PENDING').map((a) => [a.descriptor.actionId, a]),
  );
  if (!pending.size) return entries;
  return entries.map((entry) => {
    const approval = pending.get(entry.id);
    return entry.status === 'RUNNING' &&
      entry.pendingState === 'QUEUED' &&
      approval?.taskId === entry.taskId &&
      approval.descriptor.sourceTurnId === entry.turnId &&
      approval.descriptor.call.name === entry.tool
      ? { ...entry, waitingForApproval: true }
      : entry;
  });
}

export function activityDisplayState(entry: TranscriptActivity) {
  return entry.waitingForApproval ? 'WAITING_APPROVAL' : entry.pendingState;
}

export const TOOL_LABELS: Record<string, string> = {
  'project.list': '列出项目文件',
  'project.read': '读取项目文件',
  'project.search': '搜索项目',
  'workspace.list': '列出工作副本',
  'workspace.read': '读取工作副本',
  'workspace.search': '搜索工作副本',
  'workspace.edit': '修改工作副本',
  'workspace.run': '运行隔离命令',
  'workspace.log': '读取执行日志',
  'knowledge.search': '搜索资料',
  'knowledge.read': '读取资料',
  'objects.transform': '计算与处理数据',
  'objects.list': '查看已保存对象',
  'objects.read': '读取已保存对象',
  'objects.assess': '评估对象证据',
  'context.inspect': '查看本轮上下文',
  'tools.discover': '查看可用工具',
  'agent.delegate': '委派子代理',
  'procedures.read': '读取流程模板',
  'procedures.apply': '应用流程模板',
  'browser.control': '操作浏览器',
  'mcp.call': '调用 MCP 工具',
  'mcp.catalog': '查看 MCP 工具',
  'net.search': '搜索网页',
  'research.view.read': '读取分配的研究材料',
  'research.patch.propose': '提出研究修改',
  'research.read': '读取科研证据包',
  'research.propose': '提交科研证据包',
  'research.patch': '更新科研证据包',
  'research.check': '核验科研证据',
};

export function toolLabel(tool: string): string {
  const label = Object.hasOwn(TOOL_LABELS, tool) ? TOOL_LABELS[tool] : undefined;
  return label ? t(label) : tool;
}

const capabilityIcons: Record<string, IconName> = {
  'agent.delegate': 'agent',
  'knowledge.read': 'library',
  'knowledge.search': 'library',
  'net.search': 'web-search',
  'mcp.catalog': 'mcp',
  'mcp.call': 'mcp',
  'browser.control': 'computer',
  'project.list': 'folder',
  'workspace.list': 'folder',
  'project.read': 'book-open',
  'workspace.read': 'book-open',
  'project.search': 'file-search',
  'workspace.search': 'file-search',
  'workspace.log': 'file-history',
  'workspace.run': 'monitor-run',
  'workspace.edit': 'file-edit',
  'objects.list': 'database',
  'objects.read': 'file-text',
  'objects.transform': 'table',
  'objects.assess': 'evidence',
  'context.inspect': 'context',
  'tools.discover': 'work-tools',
  'procedures.read': 'notebook',
  'procedures.apply': 'plan',
  'research.view.read': 'research',
  'research.read': 'research',
  'research.propose': 'research',
  'research.patch.propose': 'file-edit',
  'research.patch': 'file-edit',
  'research.check': 'evidence',
};
type ActivityAction = Pick<ActivityEntry, 'kind' | 'tool'>;
export function activityIcon(call?: ActivityAction): IconName {
  if (!call) return 'tools';
  switch (call.kind) {
    case 'command':
      return 'monitor-run';
    case 'file-create':
      return 'file-plus';
    case 'file-edit':
      return 'pencil';
    case 'file-delete':
      return 'file-delete';
    default:
      if (Object.hasOwn(capabilityIcons, call.tool)) return capabilityIcons[call.tool]!;
      if (/image|vision/.test(call.tool)) return 'images';
      return call.kind === 'search' ? 'search' : 'tools';
  }
}

/** Show current work first. A group can contain more than one kind of edit. */
export function activityGroupIcon(
  entries: readonly Pick<ActivityEntry, 'kind' | 'tool' | 'status' | 'pendingState'>[],
): IconName {
  const active = entries.find((e) => e.pendingState === 'DISPATCHED' && e.status === 'RUNNING');
  if (active) return activityIcon(active);
  const first = activityIcon(entries[0]);
  if (entries.every((e) => activityIcon(e) === first)) return first;
  if (entries.every((e) => e.kind.startsWith('file-'))) return 'diff';
  if (entries.every((e) => /^(project|workspace)\.(list|read|search)$/.test(e.tool)))
    return 'file-search';
  return 'work-tools';
}

export const STATUS_LABELS: Record<ActivityStatus, string> = {
  RUNNING: '正在运行',
  OK: '已完成',
  FAILED: '失败',
  DENIED: '被拒绝',
  CANCELLED: '已取消',
  STALE: '回执已过期',
  UNCONFIRMED: '写入未确认',
};

export function activityStatusLabel(status: ActivityStatus, pendingState?: DisplayState): string {
  if (status === 'RUNNING') {
    if (!pendingState) return t('尚未结束');
    if (pendingState === 'WAITING_APPROVAL') return t('等待确认');
    if (pendingState === 'QUEUED') return t('已排队');
    if (pendingState === 'RECOVERY_REQUIRED') return t('等待恢复');
  }
  return t(STATUS_LABELS[status]);
}

export function activityReason(entry: Pick<ActivityEntry, 'tool' | 'reason'>) {
  if (entry.tool === 'workspace.read') {
    if (entry.reason === 'READ_ALREADY_VISIBLE') return t('当前上下文已有完整内容，已跳过重复读取');
    if (entry.reason === 'READ_LOOP_STALLED') return t('再次请求相同内容，已停止自动推进');
  }
  if (entry.tool === 'workspace.edit' && entry.reason) {
    if (entry.reason === 'EDIT_LOOP_STALLED') return t('再次提交相同编辑，已停止自动推进');
    if (entry.reason === 'FILE_CREATE_CONFLICT') return t('要求新建文件，已保留原文件');
    if (entry.reason === 'FILE_READ_REQUIRED') return t('等待核对源文件，未写入');
    if (entry.reason === 'FILE_EXACT_CONTENT_MISMATCH') return t('内容与指定原文不符，未写入');
    if (entry.reason === 'FILE_OUTSIDE_REQUESTED_TARGETS') return t('编辑超出本次指定范围，未写入');
    if (entry.reason === 'WORKSPACE_EDIT_ALREADY_APPLIED') return t('已核对成功回执，跳过重复编辑');
    if (entry.reason === 'WORKSPACE_EDIT_PARTIALLY_APPLIED')
      return t('部分编辑已完成，本次未写入，请核对剩余修改');
    if (entry.reason === 'HISTORICAL_TOOL_RESULT') return t('该编辑未应用到工作区');
    if (entry.reason.includes('CONFLICT') || entry.reason === 'WORKSPACE_SOURCE_CHANGED')
      return t('版本或文件已变化，此批编辑未应用');
    if (entry.reason.includes('LIMIT')) return t('超出编辑限额，此批编辑未应用');
  }
  if (entry.tool !== 'net.search' || !entry.reason) return entry.reason;
  switch (entry.reason) {
    case 'NET_SEARCH_RATE_LIMIT':
      return t('搜索服务暂时限流');
    case 'NET_SEARCH_BALANCE_REQUIRED':
      return t('搜索账号余额不足');
    case 'NET_SEARCH_AUTHENTICATION':
      return t('搜索服务未接受当前连接的凭据');
    case 'NET_SEARCH_QUERY_LIMIT':
      return t('搜索关键词过长');
    default:
      return t('搜索服务暂不可用');
  }
}

/** Duration is a measurement; when both ends are unknown there is nothing to show. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1_000) return ms + 'ms';
  if (ms < 10_000) return (ms / 1000).toFixed(1) + 's';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  return minutes + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
}

interface KindVerb {
  /** Used when a refusal or failure has to name the thing that was refused. */
  noun: string;
  past: string;
  ongoing: string;
}

const VERBS: Record<ActivityKind, KindVerb> = {
  command: { noun: '命令', past: '已运行', ongoing: '正在运行' },
  'file-edit': { noun: '编辑', past: '已编辑', ongoing: '正在编辑' },
  'file-create': { noun: '创建', past: '已创建', ongoing: '正在创建' },
  'file-delete': { noun: '删除', past: '已删除', ongoing: '正在删除' },
  search: { noun: '搜索', past: '已搜索', ongoing: '正在搜索' },
  tool: { noun: '调用', past: '已调用', ongoing: '正在调用' },
};

/**
 * A generic tool call still knows what it did from its name; `已调用 demo.txt`
 * would tell the reader nothing about whether the file was read or written.
 */
const TOOL_PAST: ReadonlyArray<readonly [string, string]> = [
  ['.read', '已读取'],
  ['.log', '已读取'],
  ['.list', '已列出'],
  ['.discover', '已查询'],
  ['.propose', '已提交'],
  ['.patch', '已更新'],
  ['.check', '已核验'],
];

function pastOfTool(tool: string): string {
  for (const [suffix, verb] of TOOL_PAST) if (tool.endsWith(suffix)) return verb;
  return VERBS.tool.past;
}

/** The verb a row shows, derived from the settled status rather than assumed. */
export function verbOf(
  kind: ActivityKind,
  status: ActivityStatus,
  tool?: string,
  pendingState?: DisplayState,
): string {
  const verb = VERBS[kind];
  if (status === 'RUNNING')
    return pendingState === 'DISPATCHED'
      ? t(verb.ongoing)
      : activityStatusLabel(status, pendingState);
  if (status === 'DENIED') return t('{action}被拒绝', { action: t(verb.noun) });
  if (status === 'FAILED') return t('{action}失败', { action: t(verb.noun) });
  if (status === 'CANCELLED') return t('{action}已取消', { action: t(verb.noun) });
  if (status === 'STALE' || status === 'UNCONFIRMED') return t(STATUS_LABELS[status]);
  if (kind === 'tool' && tool) return t(pastOfTool(tool));
  return t(verb.past);
}

function fileVerb(status: ActivityFile['status'], scope: ActivityEntry['writeScope']): string {
  const action = t(
    status === 'added'
      ? VERBS['file-create'].past
      : status === 'deleted'
        ? VERBS['file-delete'].past
        : VERBS['file-edit'].past,
  );
  if (scope === 'PROJECT_DIRECTORY') return t('项目目录{action}', { action });
  if (scope === 'WORKING_COPY') return t('工作副本{action}', { action });
  return action;
}

export interface ActivityRow {
  prevented?: true;
  /** One recorded call. File edits instead emit one separate row per path. */
  receipt?: ActivityEntry;
  delegateRequestId?: string;
  commandEntry?: ActivityEntry;
  readEntry?: ActivityEntry;
  key: string;
  kind: ActivityKind;
  icon: IconName;
  /** Empty when the row has nothing to name, so the label can stand alone. */
  verb: string;
  /** A path, a command, a query — or the tool's own label when the call has none. */
  text: string;
  /** Paths and commands read as references; a label does not. */
  isPath: boolean;
  /** `null` when the diff exceeded the exact budget: a guess is worse than a blank. */
  added: number | null;
  removed: number | null;
  status: ActivityStatus;
  pendingState?: DisplayState;
  durationMs: number | null;
  reason: string | null;
}

/**
 * One edit call can touch several files, and the reference product shows one row
 * per file. The call-level duration belongs to the call, so it is not repeated on
 * every file row.
 */
export function rowsOf(entry: TranscriptActivity): ActivityRow[] {
  const pendingState = activityDisplayState(entry);
  const prevented =
    entry.status === 'FAILED' &&
    entry.tool === 'workspace.edit' &&
    [
      'FILE_EXACT_CONTENT_MISMATCH',
      'FILE_READ_REQUIRED',
      'FILE_OUTSIDE_REQUESTED_TARGETS',
      'FILE_CREATE_CONFLICT',
    ].includes(entry.reason ?? '');
  const verb = prevented ? t('未写入') : verbOf(entry.kind, entry.status, entry.tool, pendingState);
  if (entry.files.length === 0) {
    const named = entry.target !== null;
    return [
      {
        key: entry.id,
        receipt: entry,
        ...(prevented && { prevented: true as const }),
        ...(entry.tool === 'agent.delegate' ? { delegateRequestId: entry.id } : {}),
        ...(entry.tool === 'workspace.run' ? { commandEntry: entry } : {}),
        ...((entry.tool === 'project.read' || entry.tool === 'workspace.read') &&
        entry.status === 'OK'
          ? { readEntry: entry }
          : {}),
        kind: entry.kind,
        icon: activityIcon(entry),
        // A bare "已调用" with nothing after it reads like a broken row.
        verb: named || entry.status !== 'OK' ? verb : '',
        text: entry.target ?? toolLabel(entry.tool),
        isPath: named,
        added: null,
        removed: null,
        status: entry.status,
        ...(pendingState && { pendingState }),
        durationMs: entry.durationMs,
        reason: activityReason(entry),
      },
    ];
  }
  return entry.files.map((file) => ({
    key: entry.id + ':' + file.path,
    ...(prevented && { prevented: true as const }),
    kind: entry.kind,
    icon: activityIcon({
      tool: entry.tool,
      kind:
        file.status === 'added'
          ? 'file-create'
          : file.status === 'deleted'
            ? 'file-delete'
            : 'file-edit',
    }),
    verb: entry.status === 'OK' ? fileVerb(file.status, entry.writeScope) : verb,
    text: file.path,
    isPath: true,
    added: file.lines === 'exact' ? file.added : null,
    removed: file.lines === 'exact' ? file.removed : null,
    status: entry.status,
    ...(pendingState && { pendingState }),
    durationMs: null,
    reason: activityReason(entry),
  }));
}

export interface ActivityGroup {
  turnId: string;
  /** Oldest first: the order the calls were dispatched. */
  entries: TranscriptActivity[];
}

function byDispatch(left: ActivityEntry, right: ActivityEntry): number {
  const a = left.startedAt;
  const b = right.startedAt;
  // Rows without a dispatch stamp cannot be placed in time; they follow the
  // measured ones instead of being given a fabricated position.
  if (a === null && b === null) return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (a !== b) return a < b ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Group by the turn that proposed the calls, which is also the anchor the
 * transcript uses to place the group. A row without a turn has no place in the
 * conversation and is dropped rather than appended to the wrong turn.
 */
export function groupByTurn(entries: readonly TranscriptActivity[]): Map<string, ActivityGroup> {
  const groups = new Map<string, ActivityGroup>();
  for (const entry of entries) {
    if (!entry.turnId) continue;
    const group = groups.get(entry.turnId) ?? { turnId: entry.turnId, entries: [] };
    group.entries.push(entry);
    groups.set(entry.turnId, group);
  }
  for (const group of groups.values()) group.entries.sort(byDispatch);
  return groups;
}

/** The collapsible header, worded from what actually happened in the turn. */
export function groupHeadline(entries: readonly TranscriptActivity[]): string {
  if (entries.some((entry) => entry.status !== 'OK')) {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const label = activityStatusLabel(entry.status, activityDisplayState(entry));
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts]
      .map(([status, count]) => t('{count} 项{status}', { status, count }))
      .join(t('，'));
  }
  // Preserve first occurrence order in the compact header, just like the expanded list.
  const parts = new Set<string>();
  for (const { kind, tool } of entries) {
    if (kind.startsWith('file-')) parts.add(t('编辑了文件'));
    else if (kind === 'command') parts.add(t('运行了命令'));
    else if (kind === 'search') parts.add(t('搜索了内容'));
    else if (tool === 'project.read' || tool === 'workspace.read') parts.add(t('读取了文件'));
    else if (tool === 'project.list' || tool === 'workspace.list') parts.add(t('查看了目录'));
    else if (tool === 'workspace.log') parts.add(t('读取了执行日志'));
    else if (tool === 'mcp.call') parts.add(t('调用了 MCP 工具'));
    else if (tool === 'agent.delegate') parts.add(t('委派了子代理'));
    else parts.add(t('调用了工具'));
  }
  return parts.size ? [...parts].join(t('，')) : t('执行了调用');
}

export function activityHeadline(group: ActivityGroup): string {
  const { entries } = group;
  const first = entries[0];
  // A single active operation is more useful than a tally. Keep the tally
  // whenever other work is waiting, interrupted, or needs attention.
  const pending = entries.filter((entry) => entry.status !== 'OK');
  const active = pending[0];
  if (
    pending.length === 1 &&
    active?.status === 'RUNNING' &&
    active.pendingState === 'DISPATCHED' &&
    active.target
  ) {
    if (active.tool === 'workspace.read' || active.tool === 'project.read')
      return t('正在读取 {target}', { target: active.target });
    if (active.kind !== 'tool')
      return (
        verbOf(active.kind, active.status, active.tool, active.pendingState) + ' ' + active.target
      );
  }
  if (entries.length > 1 && !pending.length && entries.every((entry) => entry.kind === 'command'))
    return t('运行了 {count} 条命令', { count: entries.length });
  if (first && entries.length === 1) {
    if (first.kind === 'command' && first.status === 'OK')
      return first.target ? t('已运行') + ' ' + first.target : t('运行了命令');
    if (first.tool === 'agent.delegate' && first.status === 'OK') return t('已委派子代理');
    const rows = rowsOf(first);
    if (rows.length === 1) {
      const row = rows[0]!;
      if (row.verb) return row.verb + ' ' + row.text;
      return Object.hasOwn(TOOL_LABELS, first.tool)
        ? t('已{action}', { action: row.text })
        : t('已调用 {tool}', { tool: first.tool });
    }
  }
  if (
    first &&
    (first.tool === 'project.read' || first.tool === 'workspace.read') &&
    entries.every((entry) => entry.tool === first.tool && entry.status === 'OK' && entry.target)
  ) {
    const count = new Set(entries.map((entry) => entry.target)).size;
    return count === 1 ? t('已读取 1 个文件') : t('已读取 {count} 个文件', { count });
  }
  return groupHeadline(entries);
}

/** Colour is secondary to the precise labels, especially for queued and recoverable work. */
export function activityTone(entries: readonly ActivityEntry[]) {
  if (entries.some((entry) => entry.status !== 'OK' && entry.status !== 'RUNNING'))
    return 'attention';
  if (entries.some((entry) => entry.pendingState === 'RECOVERY_REQUIRED')) return 'attention';
  if (entries.some((entry) => entry.pendingState === 'DISPATCHED')) return 'running';
  return entries.some((entry) => entry.status === 'RUNNING') ? 'waiting' : 'done';
}

/** Use the model's public explanation when there is one. Tool receipts remain the source of status. */
export function activityNote(excerpt: string): string | null {
  const text = excerpt.trim();
  if (
    !text ||
    /^(?:Requested \d+ tool operation\(s\)\.|Continuing the provider session\.)$/u.test(text) ||
    /^(?:Native tool batch rejected:|[\[{])/u.test(text)
  )
    return null;
  const firstLine = text.split(/\r?\n/u, 1)[0]!.replace(/^(?:[-*#]+\s+)+/u, '');
  const characters = Array.from(firstLine);
  return characters.length > 88 ? characters.slice(0, 87).join('') + '…' : firstLine;
}
