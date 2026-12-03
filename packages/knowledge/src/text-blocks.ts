import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';

export const BLOCK_INDEX_VERSION = 'unicode-block-bm25-v2' as const;
export const CHUNKER_VERSION = 'structure-utf8-4096-overlap256-v1' as const;
export interface TextBlock {
  blockId: string;
  artifactHash: string;
  contentHash: string;
  offsetBytes: number;
  lengthBytes: number;
  startLine: number;
  endLine: number;
  blockType: 'heading' | 'paragraph' | 'code' | 'table' | 'formula';
  sectionPath: string[];
  parentId: string | null;
  previousId: string | null;
  nextId: string | null;
  relatedIds: string[];
}
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
export function* lexicalTokens(text: string): Generator<string> {
  for (const match of text.toLowerCase().matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}_]+/gu)) {
    const value = match[0];
    if (/^\p{Script=Han}+$/u.test(value)) {
      const chars = Array.from(value);
      if (chars.length === 1) yield value;
      else for (let i = 0; i < chars.length - 1; i++) yield chars[i]! + chars[i + 1]!;
    } else yield value;
  }
}
/** Derived offsets always address the immutable UTF-8 original, including line endings. */
export function splitTextBlocks(text: string, artifactHash: string): TextBlock[] {
  const bytes = Buffer.from(text),
    blocks: TextBlock[] = [];
  const sections: Array<{ level: number; label: string; id: string }> = [];
  let offset = 0,
    lineNo = 1,
    start = 0,
    startLine = 1;
  let kind: TextBlock['blockType'] = 'paragraph',
    fence: string | null = null;
  const flush = () => {
    if (offset === start) return;
    let from = start,
      atLine = startLine,
      first: string | null = null;
    while (from < offset) {
      let end = Math.min(offset, from + 4096);
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      const content = bytes.subarray(from, end),
        value = content.toString('utf8');
      const blockId =
        'block-' + sha(canonicalJson([CHUNKER_VERSION, artifactHash, from, end])).slice(0, 48);
      const endLine = atLine + (value.match(/\n/g)?.length ?? 0);
      blocks.push({
        blockId,
        artifactHash,
        contentHash: sha(content),
        offsetBytes: from,
        lengthBytes: end - from,
        startLine: atLine,
        endLine,
        blockType: kind,
        sectionPath: sections.map((s) => s.label),
        parentId: sections.at(-1)?.id ?? null,
        previousId: blocks.at(-1)?.blockId ?? null,
        nextId: null,
        relatedIds: first && ['table', 'code', 'formula'].includes(kind) ? [first] : [],
      });
      if (blocks.length > 1) blocks[blocks.length - 2]!.nextId = blockId;
      first ??= blockId;
      let next = end < offset ? Math.max(from + 1, end - 256) : end;
      while (next < bytes.length && (bytes[next]! & 0xc0) === 0x80) next++;
      atLine += bytes.subarray(from, next).toString('utf8').match(/\n/g)?.length ?? 0;
      from = next;
    }
    start = offset;
    startLine = lineNo;
  };
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0],
      trimmed = line.trim(),
      heading = /^(#{1,6})\s+(.+)/.exec(trimmed);
    const fenceMatch = /^(\x60{3,}|~{3,})/.exec(trimmed);
    const nextKind: TextBlock['blockType'] = heading
      ? 'heading'
      : fenceMatch || fence === 'code'
        ? 'code'
        : trimmed.startsWith('$$') || fence === 'formula'
          ? 'formula'
          : /^\|.*\|/.test(trimmed)
            ? 'table'
            : 'paragraph';
    if (!fence && (heading || nextKind !== kind || !trimmed)) flush();
    if (!fence) kind = nextKind;
    if (heading)
      while (sections.length && sections.at(-1)!.level >= heading[1]!.length) sections.pop();
    offset += Buffer.byteLength(line);
    lineNo += line.match(/\n/g)?.length ?? 0;
    if (fenceMatch) {
      if (fence === 'code') {
        fence = null;
        flush();
      } else fence = 'code';
    } else if (trimmed.startsWith('$$')) {
      if (fence === 'formula' || trimmed.slice(2).includes('$$')) {
        fence = null;
        flush();
      } else fence = 'formula';
    } else if (!fence && (heading || !trimmed)) {
      flush();
      if (heading)
        sections.push({
          level: heading[1]!.length,
          label: heading[2]!.slice(0, 160),
          id: blocks.at(-1)!.blockId,
        });
    }
  }
  flush();
  return blocks;
}
export interface SearchBlockInput extends TextBlock {
  text: string;
  documentId: string;
  path: string;
  title: string;
}
export function rankTextBlocks(rows: SearchBlockInput[], query: string) {
  const terms = [...new Set(lexicalTokens(query))];
  if (!terms.length || terms.length > 64) throw new Error('INVALID_QUERY');
  const termSet = new Set(terms),
    df = new Map(terms.map((t) => [t, 0]));
  const stats = rows.map((row) => {
    const tf = new Map<string, number>();
    let length = 0;
    for (const term of lexicalTokens(row.text)) {
      length++;
      if (termSet.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
    }
    for (const term of tf.keys()) df.set(term, df.get(term)! + 1);
    return { row, tf, length };
  });
  const average = stats.reduce((n, r) => n + r.length, 0) / Math.max(1, rows.length);
  return stats
    .filter((r) => r.tf.size)
    .map(({ row, tf, length }) => {
      const score = terms.reduce((n, t) => {
        const f = tf.get(t) ?? 0;
        return f
          ? n +
              (Math.log(1 + (rows.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5)) * f * 2.2) /
                (f + 1.2 * (0.25 + (0.75 * length) / Math.max(1, average)))
          : n;
      }, 0);
      const lower = row.text.toLowerCase();
      const hit = Math.min(
        ...terms
          .filter((t) => tf.has(t))
          .map((t) => lower.indexOf(t))
          .filter((i) => i >= 0),
      );
      let start = Math.max(0, (Number.isFinite(hit) ? hit : 0) - 96);
      if (start > 0 && /[\uDC00-\uDFFF]/u.test(row.text[start]!)) start--;
      const excerpt = row.text.slice(start, start + 512).replace(/[\uD800-\uDBFF]$/u, '');
      const { text: _text, ...block } = row;
      const excerptOffsetBytes = row.offsetBytes + Buffer.byteLength(row.text.slice(0, start));
      const startLine = row.startLine + (row.text.slice(0, start).match(/\n/g)?.length ?? 0);
      return {
        ...block,
        score,
        excerpt,
        excerptOffsetBytes,
        excerptBytes: Buffer.byteLength(excerpt),
        excerptStartLine: startLine,
        excerptEndLine: startLine + (excerpt.match(/\n/g)?.length ?? 0),
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        a.offsetBytes - b.offsetBytes,
    );
}
