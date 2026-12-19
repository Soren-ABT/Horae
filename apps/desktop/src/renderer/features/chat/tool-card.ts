import { t } from '../../i18n.js';
import type { ActivityKind } from '../../../../../../packages/contracts/src/activity.js';
import {
  findCapability,
  type CapabilityRisk,
} from '../../../../../../packages/contracts/src/capabilities.js';
import {
  presentToolCall,
  type PresentableCall,
} from '../../../../../../packages/contracts/src/tool-presentation.js';
import { toolLabel } from './activity-format.js';

/**
 * The proposal card's content, projected from the recorded call.
 *
 * A proposal and its receipt are two views of the same call: the card reads the
 * call the model made, the activity row reads the call the kernel released. Both
 * take `kind` and `target` from the shared projection, so the card cannot claim
 * "编辑工作副本" while the row says "not found". The facts below are the call's
 * own arguments — a field the call does not carry stays absent rather than
 * becoming a plausible default.
 */

export interface ToolFact {
  readonly label: string;
  readonly value: string;
}

export interface ToolCard {
  readonly tool: string;
  readonly kind: ActivityKind;
  /** Reader-facing name; falls back to the raw capability name, never invented. */
  readonly label: string;
  /** Whether this build's capability catalog describes the tool at all. */
  readonly known: boolean;
  readonly target: string | null;
  readonly risk: CapabilityRisk | null;
  readonly facts: readonly ToolFact[];
}

const MAX_FACTS = 6;
const MAX_PATHS = 3;
const FILE_OPS: Readonly<Record<string, string>> = {
  create: '新增',
  write: '写入',
  append: '追加',
  replace: '替换',
  patch: '修改',
  delete: '删除',
};
const SECTIONS: Readonly<Record<string, string>> = {
  summary: '概要',
  claims: '论断',
  sources: '来源',
  analyses: '分析',
  links: '关联',
  unresolved: '未决项',
  checks: '核验',
};

function sectionName(section: string) {
  const label = Object.hasOwn(SECTIONS, section) ? SECTIONS[section] : undefined;
  return label ? t(label) : section;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function short(value: string): string {
  return value.length > 16 ? value.slice(0, 12) + '…' : value;
}

function shortList(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_PATHS).join(t('、'));
  return paths.length > MAX_PATHS
    ? t('{paths} 等 {count} 个', { paths: shown, count: paths.length })
    : shown;
}

function byteRange(args: Record<string, unknown>, lengthKey: string): string | null {
  const offset = number(args.offsetBytes) ?? 0;
  const length = number(args[lengthKey]);
  if (length === null) return null;
  return t('{start}–{end} 字节', { start: offset, end: offset + length });
}

function editFacts(args: Record<string, unknown>): ToolFact[] {
  const edits = array(args.edits).map(record);
  const paths = edits
    .map((edit) => text(edit.path))
    .filter((path): path is string => path !== null);
  const counts = new Map<string, number>();
  for (const edit of edits) {
    const op = text(edit.op);
    if (op) counts.set(op, (counts.get(op) ?? 0) + 1);
  }
  const operations = [...counts.entries()]
    .filter(([op]) => FILE_OPS[op])
    .map(([op, count]) => t(FILE_OPS[op]!) + ' ' + count)
    .join(' · ');
  const facts: ToolFact[] = [];
  if (paths.length > 0) facts.push({ label: t('文件'), value: shortList(paths) });
  if (operations) facts.push({ label: t('操作'), value: operations });
  return facts;
}

function factsOf(tool: string, raw: unknown): ToolFact[] {
  const args = record(raw);
  const facts: ToolFact[] = [];
  const add = (label: string, value: string | number | null) => {
    if (value === null || value === '') return;
    facts.push({ label: t(label), value: String(value) });
  };

  switch (tool) {
    case 'workspace.edit':
      facts.push(...editFacts(args));
      break;
    case 'workspace.run':
      add('工作目录', text(args.cwdRelative));
      add(
        '时限',
        number(args.timeoutMs) === null
          ? null
          : t('{count} 秒', { count: number(args.timeoutMs)! / 1000 }),
      );
      add('导出路径', array(args.exportPaths).length || null);
      break;
    case 'workspace.log':
      add('作业', text(args.jobId));
      add('输出', text(args.stream) === 'stderr' ? t('错误输出') : t('标准输出'));
      add('范围', byteRange(args, 'maxBytes'));
      break;
    case 'project.read':
    case 'workspace.read':
      add('范围', byteRange(args, 'maxBytes'));
      break;
    case 'project.list':
    case 'workspace.list':
    case 'project.search':
    case 'workspace.search':
      add('路径前缀', text(args.pathPrefix));
      add('条数上限', number(args.limit));
      break;
    case 'knowledge.search':
      add('条数上限', number(args.limit));
      break;
    case 'knowledge.read':
      add('文档', text(args.documentId) === null ? null : short(text(args.documentId)!));
      add('范围', byteRange(args, 'maxBytes'));
      break;
    case 'objects.read':
      add('对象', text(args.objectId));
      add('版本', text(args.version) === null ? null : short(text(args.version)!));
      break;
    case 'objects.list':
      add('条数上限', number(args.limit));
      break;
    case 'objects.assess': {
      const target = record(args.target);
      add('对象', text(record(target.source).objectId));
      add('指标', text(target.metric));
      add('记录', array(target.recordIds).length || null);
      break;
    }
    case 'objects.transform':
      add('语言', text(args.language));
      add('输入对象', array(args.inputs).length || null);
      add(
        '时限',
        number(args.timeoutMs) === null
          ? null
          : t('{count} 秒', { count: number(args.timeoutMs)! / 1000 }),
      );
      break;
    case 'tools.discover': {
      const names = array(args.names).length;
      add('指定工具', names || null);
      break;
    }
    case 'context.inspect': {
      const offset = number(args.offset) ?? 0;
      add(
        '窗口',
        number(args.limit) === null ? null : offset + '–' + (offset + number(args.limit)!),
      );
      break;
    }
    case 'procedures.read':
      add('模板版本', text(args.version) === null ? null : short(text(args.version)!));
      add('范围', byteRange(args, 'maxBytes'));
      break;
    case 'procedures.apply':
      add('模板版本', text(args.version) === null ? null : short(text(args.version)!));
      add('输入', array(args.inputs).length || null);
      break;
    case 'research.read':
      add('部分', text(args.section) === null ? null : sectionName(text(args.section)!));
      add(
        '窗口',
        number(args.limit) === null
          ? null
          : (number(args.offset) ?? 0) + '–' + ((number(args.offset) ?? 0) + number(args.limit)!),
      );
      break;
    case 'research.propose': {
      const draft = record(args.draft);
      add('档案', text(args.dossierId));
      add('论断', array(draft.claims).length || null);
      add('来源', array(draft.sources).length || null);
      break;
    }
    case 'research.patch': {
      const patch = record(args.patch);
      const operations = Object.values(patch).reduce<number>(
        (sum, value) => sum + (Array.isArray(value) ? value.length : 0),
        0,
      );
      add('档案', text(args.dossierId));
      add('修改项', operations || null);
      break;
    }
    case 'research.check': {
      const dossier = record(args.dossier);
      add('档案', text(dossier.id));
      break;
    }
    case 'research.view.read':
      add('证据视图', text(args.viewId));
      add('部分', text(args.section) === null ? null : sectionName(text(args.section)!));
      add(
        '窗口',
        number(args.limit) === null
          ? null
          : (number(args.offset) ?? 0) + '–' + ((number(args.offset) ?? 0) + number(args.limit)!),
      );
      break;
    case 'research.patch.propose': {
      const reads = array(args.readSet).length;
      add('证据视图', text(args.viewId));
      add('读取对象', reads || null);
      break;
    }
    case 'browser.control':
      add('命令', text(args.command));
      add('地址', text(args.url));
      add('标签页', text(args.tabId));
      break;
    default:
      break;
  }
  return facts.slice(0, MAX_FACTS);
}

/** One proposal call, presented. `null` when there is no call to show. */
export function projectToolCard(call: PresentableCall | null | undefined): ToolCard | null {
  if (!call || typeof call.name !== 'string' || call.name.length === 0) return null;
  const presentation = presentToolCall(call);
  const capability = findCapability(call.name);
  return {
    tool: call.name,
    kind: presentation.kind,
    label: toolLabel(call.name),
    known: !!capability,
    target: presentation.target,
    risk: capability?.risk ?? null,
    facts: factsOf(call.name, call.arguments),
  };
}

/**
 * Every call a tool proposal carries, in dispatch order.
 *
 * `tool` is the first call and `toolBatch` the remaining ones; a card that only
 * showed the first would silently drop work the model asked for.
 */
export function projectToolCards(proposal: {
  tool?: PresentableCall | null | undefined;
  toolBatch?: readonly PresentableCall[] | null | undefined;
}): ToolCard[] {
  return [proposal.tool, ...(proposal.toolBatch ?? [])]
    .map((call) => projectToolCard(call))
    .filter((card): card is ToolCard => card !== null);
}
