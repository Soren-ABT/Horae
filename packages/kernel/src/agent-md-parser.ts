import { createHash } from 'node:crypto';
import {
  AGENT_MD_INLINE_BYTES,
  AGENT_MD_MAX_BYTES,
  AGENT_MD_MAX_SECTIONS,
  AGENT_MD_PAGE_BYTES,
  AgentMdRuleSchema,
  type AgentMdRule,
  type AgentMdSummary,
} from '../../contracts/src/agent-md.js';
import { HoraeError } from '../../contracts/src/index.js';

export const agentMdHash = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
function invalid(message: string): never {
  throw new HoraeError('AGENT_MD_INVALID', message);
}
const formatMarker = '<!-- horae-agentmd:1 -->';
const transcriptMarker =
  /^--- \[(system prompt|system message|user turn|(?:tool result|injected turn|appended to a tool result|on-demand file): [^\]\r\n]{1,300})\] ---[ \t]*$/;
const directive = /^<!--\s*horae\s+(.+?)\s*-->$/;
interface Heading {
  level: number;
  title: string;
  line: number;
  start: number;
  body: number;
  rule?: AgentMdRule;
}
export interface AgentMdSection {
  headerStart: number;
  rule: AgentMdRule;
  title: string;
  start: number;
  end: number;
  hash: string;
}
export interface AgentMdDocument {
  bytes: Buffer;
  hash: string;
  format: AgentMdSummary['format'];
  sections: ReadonlyMap<string, AgentMdSection>;
}

/** Only document-level ATX headings have routing semantics. All offsets address original UTF-8. */
export function parseAgentMd(source: Buffer | string): AgentMdDocument {
  if (typeof source === 'string' && /[\uD800-\uDFFF]/u.test(source))
    invalid('Markdown 含有无效 Unicode 字符');
  const bytes = typeof source === 'string' ? Buffer.from(source) : source;
  if (!bytes.length || bytes.length > AGENT_MD_MAX_BYTES)
    invalid('AgentMD 文件须在 1 MiB 以内且非空');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    invalid('请使用 UTF-8 编码保存 Markdown');
  }
  if (!text.trim() || text.includes('\0')) invalid('请选择含有文本的 Markdown 文件');
  const first = text
    .trimStart()
    .split(/[\r\n]/, 1)[0]!
    .trimEnd();
  const structured = first === formatMarker;
  const transcript =
    first === '--- [system prompt] ---' &&
    /^--- \[(?:system message|user turn|tool result: [^\]\r\n]+|on-demand file: [^\]\r\n]+)\] ---[ \t]*\r?$/m.test(
      text,
    );
  if (!structured && first.startsWith('<!-- horae-agentmd:')) invalid('无法识别 AgentMD 格式版本');
  const headings: Heading[] = [];
  let measuredChars = 0,
    measuredBytes = 0;
  function byteAt(index: number) {
    measuredBytes += Buffer.byteLength(text.slice(measuredChars, index));
    measuredChars = index;
    return measuredBytes;
  }
  let lineNo = 0,
    fence = '',
    comment = false,
    pending: Heading | undefined;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)) {
    const start = match.index;
    const after = start + match[0].length;
    lineNo++;
    const raw = match[0].replace(/[\r\n]+$/, '');
    const line = lineNo === 1 ? raw.replace(/^\uFEFF/, '') : raw;
    const boundary = transcript && transcriptMarker.exec(line);
    if (boundary) {
      headings.push({
        level: 0,
        title: boundary[1]!,
        start: headings.length ? byteAt(start) : 0,
        body: byteAt(after),
        line: lineNo,
      });
      fence = '';
      comment = false;
      if (headings.length > AGENT_MD_MAX_SECTIONS) invalid('章节数超过 ' + AGENT_MD_MAX_SECTIONS);
      continue;
    }
    if (structured && pending && line.trim()) {
      const meta = directive.exec(line.trim());
      if (!meta) invalid('第 ' + pending.line + ' 行的二级标题后缺少 <!-- horae {...} -->');
      try {
        pending.rule = AgentMdRuleSchema.parse(JSON.parse(meta[1]!));
      } catch (err) {
        invalid(
          '第 ' + lineNo + ' 行的 AgentMD 元数据无效：' + (err as Error).message.slice(0, 400),
        );
      }
      pending.body = byteAt(after);
      pending = undefined;
      continue;
    }
    const mark = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim())
        fence = '';
      continue;
    }
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (structured && /^ {0,3}<!--\s*horae(?:\s|-->)/.test(line))
      invalid('第 ' + lineNo + ' 行的规则须紧跟二级标题');
    if (/^ {0,3}<!--/.test(line)) {
      comment = !line.includes('-->');
      continue;
    }
    if (mark && (mark[1]![0] !== '\x60' || !mark[2]!.includes('\x60'))) {
      fence = mark[1]!;
      continue;
    }
    const head = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/.exec(line);
    if (!head) continue;
    const title = (head[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
    const level = head[1]!.length;
    if (structured && level !== 2) continue;
    if (structured && !title) invalid('第 ' + lineNo + ' 行的规则标题为空');
    const heading = {
      level,
      title: title || '未命名章节',
      start: byteAt(start),
      body: byteAt(after),
      line: lineNo,
    };
    headings.push(heading);
    if (structured) pending = heading;
    if (headings.length > AGENT_MD_MAX_SECTIONS) invalid('章节数超过 ' + AGENT_MD_MAX_SECTIONS);
  }
  if (pending) invalid('第 ' + pending.line + ' 行的规则缺少元数据');
  if (structured && !headings.length) invalid('Horae AgentMD 需要至少一个二级规则标题');
  if (!structured && (!headings.length || headings[0]!.start > 0)) {
    headings.unshift({ level: 0, title: '前言', line: 1, start: 0, body: 0 });
  }
  if (headings.length > AGENT_MD_MAX_SECTIONS) invalid('章节数超过 ' + AGENT_MD_MAX_SECTIONS);
  return indexSections(
    bytes,
    headings,
    structured ? 'horae-v1' : transcript ? 'transcript' : 'markdown',
  );
}

function indexSections(
  bytes: Buffer,
  headings: Heading[],
  format: AgentMdDocument['format'],
): AgentMdDocument {
  const structured = format === 'horae-v1',
    transcript = format === 'transcript';
  let alwaysBytes = 0;
  const sections = new Map<string, AgentMdSection>(),
    parents: Heading[] = [],
    used = new Map<string, number>();
  for (const [index, h] of headings.entries()) {
    let rule = h.rule;
    if (!rule) {
      while (parents.length && parents.at(-1)!.level >= h.level) parents.pop();
      const chain = [...parents.map((x) => x.title), h.title].join(' / ');
      parents.push(h);
      const slug = h.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 42);
      const key =
        (slug && /^[a-z]/.test(slug) ? slug : 'section') + '-' + agentMdHash(chain).slice(0, 8);
      const ordinal = (used.get(key) ?? 0) + 1;
      used.set(key, ordinal);
      rule = {
        id: ordinal === 1 ? key : key + '-' + ordinal,
        load: !transcript && bytes.length <= AGENT_MD_PAGE_BYTES ? 'always' : 'reference',
      };
    }
    if (sections.has(rule.id)) invalid('第 ' + h.line + ' 行重复使用章节 ID ' + rule.id);
    const start = structured ? h.body : h.start;
    const end = headings[index + 1]?.start ?? bytes.length;
    if (structured && !bytes.subarray(start, end).toString('utf8').trim())
      invalid('章节 ' + rule.id + ' 的正文为空');
    if (rule.load === 'always') alwaysBytes += end - start;
    if (
      rule.load !== 'reference' &&
      (end - start > AGENT_MD_INLINE_BYTES || alwaysBytes > AGENT_MD_INLINE_BYTES)
    )
      invalid('章节 ' + rule.id + ' 超过每轮 16 KiB 正文预算。请将长材料设为 reference。');
    sections.set(rule.id, {
      headerStart: h.start,
      rule,
      title: (transcript && h.level > 0 ? parents[0]!.title + ' / ' + h.title : h.title).slice(
        0,
        240,
      ),
      start,
      end,
      hash: agentMdHash(bytes.subarray(start, end)),
    });
  }
  return {
    bytes,
    hash: agentMdHash(bytes),
    format,
    sections,
  };
}

export function agentMdSummary(doc: AgentMdDocument, name: string): AgentMdSummary {
  return {
    name,
    hash: doc.hash,
    bytes: doc.bytes.length,
    format: doc.format,
    sections: [...doc.sections.values()].map((s) => ({
      ...s.rule,
      ...(s.rule.roles && { roles: [...s.rule.roles] }),
      ...(s.rule.modes && { modes: [...s.rule.modes] }),
      ...(s.rule.tools && { tools: [...s.rule.tools] }),
      ...(s.rule.paths && { paths: [...s.rule.paths] }),
      ...(s.rule.signals && { signals: [...s.rule.signals] }),
      title: s.title,
      bytes: s.end - s.start,
    })),
  };
}
export function agentMdPage(
  doc: AgentMdDocument,
  section: AgentMdSection,
  offset: number,
  max: number,
) {
  const start = section.start + offset;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    start >= section.end ||
    (doc.bytes[start]! & 0xc0) === 0x80 ||
    !Number.isSafeInteger(max) ||
    max < 4
  )
    invalid('请使用有效的 UTF-8 章节字节偏移和分页大小');
  let end = Math.min(start + max, section.end);
  while (end < section.end && (doc.bytes[end]! & 0xc0) === 0x80) end--;
  return {
    content: doc.bytes.subarray(start, end).toString('utf8'),
    startByte: start,
    endByte: end,
    nextOffsetBytes: end < section.end ? end - section.start : null,
  };
}
