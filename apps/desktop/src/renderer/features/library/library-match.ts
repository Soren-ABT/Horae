import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import { t } from '../../i18n.js';

export type LibraryMatch = NonNullable<KnowledgeLibraryPage['items'][number]['match']> & {
  /** Reader-only start of the bounded context before a literal phrase. */
  contextOffsetBytes?: number;
};

export function matchLocation(match: LibraryMatch) {
  if (match.pageIndex !== undefined) return t('物理第 {page} 页', { page: match.pageIndex + 1 });
  // A terminating line break places the byte cursor on the next line. The quote ends before it.
  const boundary =
    match.excerpt.endsWith('\n') &&
    match.endLine - match.startLine === match.excerpt.split('\n').length - 1;
  const end = boundary ? match.endLine - 1 : match.endLine;
  return match.startLine === end
    ? t('第 {line} 行', { line: match.startLine })
    : t('第 {start}–{end} 行', { start: match.startLine, end });
}

/** Keep the exact phrase visible even when the surrounding excerpt spans many lines. */
export function focusMatch(original: LibraryMatch, query: string) {
  const { excerpt } = original;
  const fallback = { match: original, snippet: excerpt };
  if (!query) return fallback;
  let index = excerpt.indexOf(query);
  if (index < 0) {
    const folded = excerpt.toLowerCase();
    const needle = query.toLowerCase();
    if (folded.length !== excerpt.length || needle.length !== query.length) return fallback;
    index = folded.indexOf(needle);
  }
  if (index < 0) return fallback;
  const before = excerpt.slice(0, index);
  const phrase = excerpt.slice(index, index + query.length);
  const after = excerpt.slice(index + query.length);
  const prefix = Array.from(before.slice(before.lastIndexOf('\n') + 1));
  const head = prefix.length > 12 ? '…' + prefix.slice(-12).join('') : prefix.join('');
  const snippet = head + phrase + after.split('\n', 1)[0];
  const encode = new TextEncoder();
  const offsetBytes = original.offsetBytes + encode.encode(before).byteLength;
  const startLine = original.startLine + before.split('\n').length - 1;
  // Only narrow the reader target. Preserve the original result, page and relevance score.
  const match = {
    ...original,
    excerpt: phrase,
    offsetBytes,
    contextOffsetBytes: offsetBytes - encode.encode(prefix.slice(-48).join('')).byteLength,
    bytesRead: encode.encode(phrase).byteLength,
    startLine,
    endLine: startLine + phrase.split('\n').length - 1,
  };
  return { match, snippet };
}

/** A byte offset in the registered source is not a JavaScript string index. */
export function matchSelection(text: string, match: LibraryMatch | undefined, pageOffset = 0) {
  if (!match) return {};
  const offsetBytes = match.offsetBytes - pageOffset;
  const { bytesRead } = match;
  if (
    !Number.isSafeInteger(offsetBytes) ||
    !Number.isSafeInteger(bytesRead) ||
    offsetBytes < 0 ||
    bytesRead <= 0
  )
    return {};
  const bytes = new TextEncoder().encode(text);
  if (offsetBytes + bytesRead > bytes.length) return {};
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    const start = decode.decode(bytes.subarray(0, offsetBytes)).length;
    const quote = decode.decode(bytes.subarray(offsetBytes, offsetBytes + bytesRead));
    if (quote !== match.excerpt) return {};
    return { initialMode: 'source' as const, selection: { start, end: start + quote.length } };
  } catch {
    // If a boundary falls inside a code point, keep the reader usable without a false highlight.
    return {};
  }
}
