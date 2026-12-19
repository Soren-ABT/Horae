import {
  AGENT_MD_INLINE_BYTES,
  AGENT_MD_MAX_SECTIONS,
  type AgentMdCommand,
  type AgentMdPreferences,
  type AgentMdSettings,
} from '../../contracts/src/agent-md.js';
import { HoraeError } from '../../contracts/src/index.js';
import {
  agentMdHash,
  parseAgentMd,
  type AgentMdDocument,
  type AgentMdSection,
} from './agent-md-parser.js';

export type ChapterEdit = { id: string; baseHash: string; content: string | null };
const fail = (message: string): never => {
  throw new HoraeError('AGENT_MD_INVALID', message);
};
const bytes = (d: AgentMdDocument, s: AgentMdSection) => d.bytes.subarray(s.start, s.end);
const fingerprint = (s: AgentMdSection) => agentMdHash(JSON.stringify([s.rule, s.hash]));
type EditCommand = Extract<AgentMdCommand, { action: 'chapter' }>;
export function changeChapter(doc: AgentMdDocument, edits: ChapterEdit[], cmd: EditCommand) {
  const current = doc.sections.get(cmd.id);
  const others = edits.filter((e) => e.id !== cmd.id);
  if (cmd.change.kind === 'reset') return others;
  if (!current || current.rule.load === 'reference' || cmd.baseHash !== fingerprint(current))
    throw new HoraeError('AGENT_MD_CONFLICT', '出厂章节已更新，请重新核对。');
  return [
    ...others,
    {
      id: cmd.id,
      baseHash: cmd.baseHash,
      content: cmd.change.kind === 'disable' ? null : cmd.change.content,
    },
  ];
}
export function customizeFactory(doc: AgentMdDocument, edits: ChapterEdit[]) {
  const chapters: NonNullable<AgentMdSettings['chapters']> = [];
  const remaining = new Map(edits.map((e) => [e.id, e]));
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const [id, s] of doc.sections) {
    if (s.rule.load === 'reference') continue;
    const baseHash = fingerprint(s);
    const patch = remaining.get(id);
    remaining.delete(id);
    const state = !patch
      ? 'factory'
      : baseHash !== patch.baseHash
        ? 'conflict'
        : patch.content === null
          ? 'disabled'
          : 'custom';
    chapters.push({
      id,
      title: s.title,
      content: patch?.content ?? bytes(doc, s).toString('utf8').trim(),
      ...(state === 'conflict'
        ? {
            factoryContent: bytes(doc, s).toString('utf8').trim(),
            previouslyDisabled: patch?.content === null,
          }
        : {}),
      baseHash,
      state,
    });
    if (!patch || state === 'conflict') continue;
    parts.push(doc.bytes.subarray(cursor, patch.content === null ? s.headerStart : s.start));
    if (patch.content !== null) parts.push(Buffer.from(patch.content + '\n\n'));
    cursor = s.end;
  }
  for (const edit of remaining.values())
    chapters.push({
      ...edit,
      title: edit.id,
      content: edit.content ?? '',
      previouslyDisabled: edit.content === null,
      state: 'conflict',
    });
  if (!parts.length) return { chapters, document: doc };
  parts.push(doc.bytes.subarray(cursor));
  const document = parseAgentMd(Buffer.concat(parts));
  // A chapter edit must not change the rules or swallow later chapters in an open fence.
  const disabled = new Set(chapters.filter((c) => c.state === 'disabled').map((c) => c.id));
  const replacements = new Map(
    chapters.filter((c) => c.state === 'custom').map((c) => [c.id, c.content]),
  );
  if (document.sections.size !== doc.sections.size - disabled.size)
    fail('章节编辑不能增加或吞并其他章节，请检查二级标题和代码围栏。');
  for (const [id, s] of doc.sections) {
    if (disabled.has(id)) continue;
    const after = document.sections.get(id);
    if (
      !after ||
      JSON.stringify(after.rule) !== JSON.stringify(s.rule) ||
      (replacements.has(id)
        ? bytes(document, after).toString('utf8').trim() !== replacements.get(id)
        : after.hash !== s.hash)
    )
      fail('请只修改该节正文，保留其他章节。');
  }
  return { chapters, document };
}

export const preferenceTitles = {
  reply: '回复风格',
  work: '共同工作偏好',
  general: 'Horae 通用',
  coding: 'Hephaestus 编程',
  research: 'Metis 科研',
} as const;
export function preferenceDocument(prefs: AgentMdPreferences) {
  const present = (Object.keys(preferenceTitles) as Array<keyof AgentMdPreferences>).filter((k) =>
    prefs[k]?.trim(),
  );
  if (!present.length) return undefined;
  const source = ['<!-- horae-agentmd:1 -->', '# Horae 个人偏好'];
  for (const k of present) {
    const roles =
      k === 'reply' ? ['main', 'commander'] : ['main', 'commander', 'worker', 'reasoning'];
    const rule = {
      id: 'horae-pref-' + k,
      load: 'when',
      roles,
      ...(k !== 'work' && k !== 'reply' ? { modes: [k] } : {}),
    };
    source.push(
      '## ' + preferenceTitles[k],
      '<!-- horae ' + JSON.stringify(rule) + ' -->',
      prefs[k]!.trim(),
      '',
    );
  }
  const doc = parseAgentMd(source.join('\n'));
  if (
    doc.sections.size !== present.length ||
    present.some((k) => {
      const s = doc.sections.get('horae-pref-' + k);
      return !s || bytes(doc, s).toString('utf8').trim() !== prefs[k]!.trim();
    })
  )
    fail('快捷偏好不能包含额外规则，请改用个人手册。');
  return doc;
}

// Store both inputs as one immutable byte string. Index them independently so adding a
// preference cannot move a Markdown manual across its 4 KiB boundary or reclassify history.
export function combinedPersonal(prefix: AgentMdDocument, raw: AgentMdDocument): AgentMdDocument {
  if (prefix.format !== 'horae-v1' || prefix.bytes.length > AGENT_MD_INLINE_BYTES * 2)
    fail('个人偏好格式或长度无效。');
  const sections = new Map(prefix.sections);
  const offset = prefix.bytes.length;
  for (const [id, s] of raw.sections) {
    if (sections.has(id)) fail('个人手册与快捷偏好 ID 重复，请修改手册中的 ' + id);
    sections.set(id, {
      ...s,
      headerStart: s.headerStart + offset,
      start: s.start + offset,
      end: s.end + offset,
    });
  }
  if (sections.size > AGENT_MD_MAX_SECTIONS) fail('个人偏好和手册合计超过章节上限。');
  const joined = Buffer.concat([prefix.bytes, raw.bytes]);
  return { bytes: joined, hash: agentMdHash(joined), format: raw.format, sections };
}
