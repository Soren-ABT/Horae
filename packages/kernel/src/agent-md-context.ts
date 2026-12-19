import { posix } from 'node:path';
import {
  AGENT_MD_INLINE_BYTES,
  AGENT_MD_PAGE_BYTES,
  AgentMdRole,
  AgentMdMode,
  type AgentMdManifest,
  type AgentMdRead,
  type AgentMdRef,
  type AgentMdRule,
  type AgentMdSignal,
  type AgentMdSurface,
} from '../../contracts/src/agent-md.js';
import { HoraeError, type Mode } from '../../contracts/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import {
  agentMdHash,
  agentMdPage,
  type AgentMdDocument,
  type AgentMdSection,
} from './agent-md-parser.js';
import { readAgentMd, runAgentMdSources } from './agent-md-documents.js';
import { boundAgentMdSurface } from './agent-md-packet.js';
import { agentMdPages, cachedAgentMdSelection } from './agent-md-selection-cache.js';
import { requestSignals } from './agent-md-signals.js';
export { agentMdPacket, projectedAgentMdManifest } from './agent-md-packet.js';

type Role = NonNullable<AgentMdRule['roles']>[number];
type Card = AgentMdManifest['references'][number];
export interface AgentMdFrame {
  role: Role;
  mode: Mode;
  tools: readonly string[];
  paths: readonly string[];
  question: string;
  signals?: readonly AgentMdSignal[] | undefined;
}
type Frame = AgentMdFrame;
function matchesPaths(patterns: readonly string[], paths: readonly string[]) {
  return patterns.some((pattern) => paths.some((path) => posix.matchesGlob(path, pattern)));
}
function applies(rule: AgentMdRule, frame: Frame) {
  return (
    (!rule.roles || rule.roles.includes(frame.role)) &&
    (!rule.modes || rule.modes.includes(frame.mode)) &&
    (!rule.signals || rule.signals.some((signal) => frame.signals?.includes(signal))) &&
    (!rule.tools || rule.tools.some((tool) => frame.tools.includes(tool))) &&
    (!rule.paths || matchesPaths(rule.paths, frame.paths))
  );
}
interface Entry {
  doc: AgentMdDocument;
  section: AgentMdSection;
  card: Card;
}
const pathIndexes = new WeakMap<AgentMdDocument, AgentMdSection[]>();
function pathSections(doc: AgentMdDocument) {
  let indexed = pathIndexes.get(doc);
  if (!indexed) {
    indexed = [...doc.sections.values()].filter((s) => s.rule.paths);
    pathIndexes.set(doc, indexed);
  }
  return indexed;
}
export function selectAgentMd(
  sources: AgentMdRef[],
  artifacts: Pick<ArtifactStore, 'read'>,
  frame: Frame,
): AgentMdSurface {
  if (frame.role === 'main' || frame.role === 'commander' || frame.role === 'worker') {
    const signals = new Set([
      ...(frame.signals ?? []),
      ...requestSignals(frame.question, frame.mode),
    ]);
    if (signals.has('inspect-only')) signals.delete('edit-requested');
    frame = { ...frame, signals: [...signals].sort() };
  }
  const documents = sources.map((ref) => ({ ref, doc: readAgentMd(artifacts, ref) }));
  const pages = agentMdPages(documents, frame.question);
  // Cache routing decisions instead of the user's message and the workspace paths it mentions.
  const pathMatches = documents.map(({ doc }) =>
    frame.paths.length
      ? pathSections(doc)
          .filter(({ rule }) => matchesPaths(rule.paths!, frame.paths))
          .map(({ rule }) => rule.id)
      : [],
  );
  const key = JSON.stringify([
    sources,
    frame.role,
    frame.mode,
    frame.signals ?? [],
    frame.tools,
    pathMatches,
    [...pages],
  ]);
  return cachedAgentMdSelection(artifacts, key, () => selectSections(documents, frame, pages));
}
/** Check the fixed mode and role combinations at save time. Conditional tools, paths
 * and receipts still need the actual turn to determine which rules overlap. */
export function validateAgentMdScopes(documents: Array<{ ref: AgentMdRef; doc: AgentMdDocument }>) {
  for (const mode of AgentMdMode.options)
    for (const role of AgentMdRole.options)
      selectSections(documents, { mode, role, tools: [], paths: [], question: '' }, new Map());
}
function selectSections(
  documents: Array<{ ref: AgentMdRef; doc: AgentMdDocument }>,
  frame: Frame,
  pages: ReturnType<typeof agentMdPages>,
): AgentMdSurface {
  const loaded: AgentMdManifest['loaded'] = [],
    references: Card[] = [],
    bodies: string[] = [];
  const entries: Entry[] = [];
  const versions: AgentMdRef[] = [];
  for (const { ref, doc } of documents) {
    versions.push({ ...ref, format: doc.format, bytes: doc.bytes.length });
    for (const section of doc.sections.values()) {
      // Unannotated personal notes are reply preferences. Explicit v1 rules retain their scope.
      if (
        ref.origin === 'personal' &&
        doc.format === 'markdown' &&
        section.rule.load === 'always' &&
        frame.role !== 'main' &&
        frame.role !== 'commander'
      )
        continue;
      if (!applies(section.rule, frame)) continue;
      const card = {
        origin: ref.origin,
        id: section.rule.id,
        title: section.title,
        startByte: section.start,
        endByte: section.end,
        hash: section.hash,
      };
      entries.push({ doc, section, card });
      if (section.rule.load === 'reference') references.push(card);
    }
  }
  const eligible = entries.filter((e) => e.section.rule.load !== 'reference');
  const required = eligible.reduce((n, e) => n + e.section.end - e.section.start, 0);
  if (required > AGENT_MD_INLINE_BYTES)
    throw new HoraeError(
      'AGENT_MD_REQUIRED_LIMIT',
      '本轮匹配的 AgentMD 正文为 ' +
        required +
        ' 字节，超过 ' +
        AGENT_MD_INLINE_BYTES +
        '。请在设置中缩短规则或改用 reference：' +
        eligible
          .map((e) => e.card.origin + '#' + e.card.id)
          .join('、')
          .slice(0, 400),
    );
  let optionalBytes = AGENT_MD_INLINE_BYTES - required;
  for (const { doc, section, card } of entries) {
    let reason: AgentMdManifest['loaded'][number]['reason'], content: string;
    let startByte = section.start,
      endByte = section.end,
      nextOffsetBytes: number | null = null;
    if (section.rule.load === 'reference') {
      const page = pages.get(card.origin + '#' + card.id);
      if (
        !page ||
        optionalBytes < 4 ||
        page.offset >= section.end - section.start ||
        (doc.bytes[section.start + page.offset]! & 0xc0) === 0x80
      )
        continue;
      ({ content, startByte, endByte, nextOffsetBytes } = agentMdPage(
        doc,
        section,
        page.offset,
        Math.min(AGENT_MD_PAGE_BYTES, optionalBytes),
      ));
      optionalBytes -= endByte - startByte;
      reason = page.reason;
    } else {
      reason = section.rule.load;
      content = doc.bytes.subarray(startByte, endByte).toString('utf8');
    }
    loaded.push({
      ...card,
      startByte,
      endByte,
      nextOffsetBytes,
      reason,
      contentHash:
        startByte === section.start && endByte === section.end
          ? section.hash
          : agentMdHash(content),
    });
    bodies.push(content);
  }
  return boundAgentMdSurface({
    manifest: {
      version: 1,
      selector: {
        role: frame.role,
        mode: frame.mode,
        tools: [...frame.tools],
        ...(frame.signals?.length ? { signals: [...frame.signals] } : {}),
      },
      sources: versions,
      loaded,
      references,
    },
    bodies,
  });
}
export function agentMdEditRefreshRequired(
  artifacts: Pick<ArtifactStore, 'read'>,
  manifest: AgentMdManifest | undefined,
  paths: readonly string[],
) {
  if (!manifest?.selector || !paths.length) return false;
  const frame = { ...manifest.selector, paths, question: '' };
  const loaded = new Set(manifest.loaded.map((c) => c.origin + '#' + c.id + '#' + c.contentHash));
  return manifest.sources.some((ref) =>
    pathSections(readAgentMd(artifacts, ref)).some(
      ({ rule, hash }) =>
        rule.load === 'when' &&
        applies(rule, frame) &&
        !loaded.has(ref.origin + '#' + rule.id + '#' + hash),
    ),
  );
}
export function taskAgentMd(
  store: Pick<Store, 'getRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  taskId: string,
  frame: Frame,
  runId?: string,
) {
  return selectAgentMd(runAgentMdSources(store, taskId, runId), artifacts, frame);
}
/** A read can address only the exact origin/version and sections visible in the issuing turn. */
export function inspectAgentMd(
  artifacts: Pick<ArtifactStore, 'read'>,
  manifest: AgentMdManifest | undefined,
  query: AgentMdRead,
  offset: number,
  limit: number,
) {
  const ref = manifest?.sources.find((s) => s.origin === query.origin && s.hash === query.hash);
  if (!ref || !manifest) throw new HoraeError('AGENT_MD_NOT_IN_SCOPE', '该版本不在本轮指令范围内');
  const cards = manifest.references.filter((c) => c.origin === ref.origin);
  if (!query.sectionId) {
    const slice = cards
      .slice(offset, offset + limit)
      .map(({ id, title, startByte, endByte }) => ({ id, title, bytes: endByte - startByte }));
    return {
      status: 'OK' as const,
      scannedBytes: 0,
      payload: {
        origin: ref.origin,
        hash: ref.hash,
        sections: slice,
        nextOffset: offset + slice.length < cards.length ? offset + slice.length : null,
      },
    };
  }
  const visible =
    cards.find((c) => c.id === query.sectionId) ??
    manifest.loaded.find((c) => c.origin === ref.origin && c.id === query.sectionId);
  const doc = readAgentMd(artifacts, ref),
    section = doc.sections.get(query.sectionId);
  if (!visible || !section || section.hash !== visible.hash)
    throw new HoraeError('AGENT_MD_NOT_IN_SCOPE', '该章节不在本轮指令范围内');
  const page = agentMdPage(doc, section, query.offsetBytes, query.maxBytes);
  return {
    status: 'OK' as const,
    scannedBytes: page.endByte - page.startByte,
    payload: {
      origin: ref.origin,
      hash: ref.hash,
      sectionId: section.rule.id,
      sectionHash: section.hash,
      ...page,
    },
  };
}
