import type { IconName } from '../../icons.js';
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
 * load it without a bundler. Everything here is a pure function of an
 * `ActivityEntry`: no row is invented, and a field the record does not carry
 * (a duration, a line count) stays empty instead of becoming a plausible number.
 */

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

export function activityIcon(call?: { kind: ActivityKind; tool: string }): IconName {
  if (!call) return 'activity';
  switch (call.kind) {
    case 'command':
      return 'terminal';
    case 'search':
      return 'search';
    case 'file-create':
      return 'file-plus';
    case 'file-edit':
      return 'compose';
    case 'file-delete':
      return 'file';
    case 'tool':
      if (call.tool === 'project.list' || call.tool === 'workspace.list') return 'folder';
      if (
        call.tool === 'project.read' ||
        call.tool === 'workspace.read' ||
        call.tool === 'knowledge.read'
      )
        return 'file';
      if (call.tool === 'browser.control') return 'globe';
      return 'activity';
  }
}

export const STATUS_LABELS: Record<ActivityStatus, string> = {
  RUNNING: '正在运行',
  OK: '已完成',
  FAILED: '失败',
  DENIED: '被拒绝',
  CANCELLED: '已取消',
};

export function activityStatusLabel(
  status: ActivityStatus,
  pendingState?: ActivityPendingState,
): string {
  if (status === 'RUNNING') {
    if (!pendingState) return '尚未结束';
    if (pendingState === 'QUEUED') return '已排队';
    if (pendingState === 'RECOVERY_REQUIRED') return '等待恢复';
  }
  return STATUS_LABELS[status];
}

/** Duration is a measurement; when both ends are unknown there is nothing to show. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1_000) return ms + 'ms';
  const seconds = ms / 1_000;
  if (seconds < 60) return (seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds))) + 's';
  const minutes = Math.floor(seconds / 60);
  return minutes + 'm ' + String(Math.round(seconds % 60)).padStart(2, '0') + 's';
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
  pendingState?: ActivityPendingState,
): string {
  const verb = VERBS[kind];
  if (status === 'RUNNING')
    return pendingState === 'DISPATCHED' ? verb.ongoing : activityStatusLabel(status, pendingState);
  if (status === 'DENIED') return verb.noun + '被拒绝';
  if (status === 'FAILED') return verb.noun + '失败';
  if (status === 'CANCELLED') return verb.noun + '已取消';
  if (kind === 'tool' && tool) return pastOfTool(tool);
  return verb.past;
}

function fileVerb(status: ActivityFile['status']): string {
  if (status === 'added') return VERBS['file-create'].past;
  if (status === 'deleted') return VERBS['file-delete'].past;
  return VERBS['file-edit'].past;
}

export interface ActivityRow {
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
  durationMs: number | null;
  reason: string | null;
}

/**
 * One edit call can touch several files, and the reference product shows one row
 * per file. The call-level duration belongs to the call, so it is not repeated on
 * every file row.
 */
export function rowsOf(entry: ActivityEntry): ActivityRow[] {
  const verb = verbOf(entry.kind, entry.status, entry.tool, entry.pendingState);
  if (entry.files.length === 0) {
    const named = entry.target !== null;
    return [
      {
        key: entry.id,
        ...((entry.tool === 'project.read' || entry.tool === 'workspace.read') &&
        entry.status === 'OK'
          ? { readEntry: entry }
          : {}),
        kind: entry.kind,
        icon: activityIcon(entry),
        // A bare "已调用" with nothing after it reads like a broken row.
        verb: named || entry.status !== 'OK' ? verb : '',
        text: entry.target ?? TOOL_LABELS[entry.tool] ?? entry.tool,
        isPath: named,
        added: null,
        removed: null,
        status: entry.status,
        durationMs: entry.durationMs,
        reason: entry.reason,
      },
    ];
  }
  return entry.files.map((file) => ({
    key: entry.id + ':' + file.path,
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
    verb: entry.status === 'OK' ? fileVerb(file.status) : verb,
    text: file.path,
    isPath: true,
    added: file.lines === 'exact' ? file.added : null,
    removed: file.lines === 'exact' ? file.removed : null,
    status: entry.status,
    durationMs: null,
    reason: entry.reason,
  }));
}

export interface ActivityGroup {
  turnId: string;
  /** Oldest first: the order the calls were dispatched. */
  entries: ActivityEntry[];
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
export function groupByTurn(entries: readonly ActivityEntry[]): Map<string, ActivityGroup> {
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
export function groupHeadline(entries: readonly ActivityEntry[]): string {
  if (entries.some((entry) => entry.status !== 'OK')) {
    const counts = new Map<string, number>();
    for (const { status, pendingState } of entries) {
      const label = activityStatusLabel(status, pendingState);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts].map(([label, count]) => count + ' 项' + label).join('，');
  }
  const kinds = new Set(entries.map((entry) => entry.kind));
  const parts: string[] = [];
  if (kinds.has('file-edit') || kinds.has('file-create') || kinds.has('file-delete'))
    parts.push('编辑了文件');
  if (kinds.has('command')) parts.push('运行了命令');
  if (kinds.has('search')) parts.push('搜索了内容');
  if (kinds.has('tool')) parts.push('调用了工具');
  return parts.length > 0 ? parts.join('，') : '执行了调用';
}

export function activityHeadline(group: ActivityGroup): string {
  const { entries } = group;
  const first = entries[0];
  if (first && entries.length === 1) {
    const rows = rowsOf(first);
    if (rows.length === 1) {
      const row = rows[0]!;
      if (row.verb) return row.verb + ' ' + row.text;
      return TOOL_LABELS[first.tool] ? '已' + row.text : '已调用 ' + first.tool;
    }
  }
  if (
    first &&
    (first.tool === 'project.read' || first.tool === 'workspace.read') &&
    entries.every((entry) => entry.tool === first.tool && entry.status === 'OK' && entry.target)
  ) {
    return '已读取 ' + new Set(entries.map((entry) => entry.target)).size + ' 个文件';
  }
  return groupHeadline(entries);
}
