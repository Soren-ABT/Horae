import {
  AGENT_MD_PAGE_BYTES,
  AgentMdSurfaceSchema,
  type AgentMdRef,
  type AgentMdSurface,
} from '../../contracts/src/agent-md.js';
import { canonicalJson } from '../../contracts/src/index.js';
import type { AgentMdDocument } from './agent-md-parser.js';

type Page = { offset: number; reason: 'mention' | 'heading' };
type Source = { ref: AgentMdRef; doc: AgentMdDocument };
const headings = new WeakMap<AgentMdDocument, Array<{ id: string; words: string[] }>>();

function searchableHeadings(doc: AgentMdDocument) {
  let index = headings.get(doc);
  if (!index) {
    index = [];
    for (const { rule, title } of doc.sections.values())
      if (rule.load === 'reference')
        index.push({ id: rule.id, words: title.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [] });
    headings.set(doc, index);
  }
  return index;
}

export function agentMdPages(sources: Source[], question: string) {
  const pages = new Map<string, Page>();
  let mentioned = false;
  for (const match of question.matchAll(
    /@agentmd\((builtin|personal)#([a-z][a-z0-9-]{0,63})(?::(\d{1,9}))?\)/g,
  )) {
    mentioned = true;
    if (
      sources.some(
        ({ ref, doc }) =>
          ref.origin === match[1] && doc.sections.get(match[2]!)?.rule.load === 'reference',
      )
    )
      pages.set(match[1] + '#' + match[2], { offset: Number(match[3] ?? 0), reason: 'mention' });
  }
  if (
    mentioned ||
    !question ||
    !sources.some(({ doc }) => doc.format === 'markdown' && doc.bytes.length > AGENT_MD_PAGE_BYTES)
  )
    return pages;
  const text = question.toLowerCase();
  // Ordinary Markdown generates unconditional reference rules. Structured and transcript
  // chapters keep their explicit routing. Strict comparisons preserve document order on ties.
  let first = '',
    second = '',
    firstScore = 0,
    secondScore = 0;
  for (const { ref, doc } of sources) {
    if (doc.format !== 'markdown') continue;
    for (const { id, words } of searchableHeadings(doc)) {
      const score = words.reduce((n, word) => n + (text.includes(word) ? word.length : 0), 0);
      if (score > firstScore) {
        second = first;
        secondScore = firstScore;
        first = ref.origin + '#' + id;
        firstScore = score;
      } else if (score > secondScore) {
        second = ref.origin + '#' + id;
        secondScore = score;
      }
    }
  }
  for (const key of [first, second]) if (key) pages.set(key, { offset: 0, reason: 'heading' });
  return pages;
}

// Only detached, recursively frozen JSON is shared between turns or across compiler calls.
export function freezeAgentMdJson<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeAgentMdJson(child);
    Object.freeze(value);
  }
  return value;
}

const caches = new WeakMap<object, Map<string, AgentMdSurface>>();
const verified = new WeakSet<AgentMdSurface>();
const maxSelectionsPerStore = 8;

export function cachedAgentMdSelection(owner: object, key: string, build: () => AgentMdSurface) {
  let cache = caches.get(owner);
  if (!cache) caches.set(owner, (cache = new Map()));
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const selection = freezeAgentMdJson(AgentMdSurfaceSchema.parse(build()));
  verified.add(selection);
  if (cache.size >= maxSelectionsPerStore) cache.delete(cache.keys().next().value!);
  cache.set(key, selection);
  return selection;
}

export function isVerifiedAgentMdSelection(surface: AgentMdSurface) {
  return verified.has(surface);
}

export function validatedAgentMdSelection(surface: AgentMdSurface) {
  return verified.has(surface)
    ? surface
    : AgentMdSurfaceSchema.parse(JSON.parse(canonicalJson(surface)));
}
