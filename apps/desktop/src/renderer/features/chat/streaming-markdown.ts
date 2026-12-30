import type { ExtraProps } from 'react-markdown';
import { previewTableHead } from './chat-table-columns.js';
import './streaming-markdown.css';

// Batch short paragraphs so one long answer does not create thousands of processors.
const minimumBatch = 1024;
type Previous = { text: string; batches: string[] };

/** One memo per reply. An append can still change the final block, or add a
 * definition that resolves an earlier link. A replacement (including a corrected
 * saved answer or an abandoned React render) always computes its own boundaries. */
export function createMarkdownBatcher() {
  let previous: Previous | undefined;
  return (text: string) => {
    if (previous?.text === text) return previous.batches;
    const batches = markdownBatches(text, previous);
    previous = { text, batches };
    return batches;
  };
}

/** A growing reply can reuse completed groups of top-level blocks. Blank lines inside
 * fences, loose lists and indented continuations are not independent boundaries.
 * Keep document-wide definitions together and leave ambiguous suffixes to remark. */
export function markdownBatches(text: string, previous?: Previous): string[] {
  if (text.length < minimumBatch) return [text];
  const prefix =
    previous && previous.batches.length > 1 && text.startsWith(previous.text) ? previous : null;
  let start = prefix ? prefix.text.length - prefix.batches.at(-1)!.length : 0;
  // A cut is always after a blank line, so these patterns cannot straddle it.
  if (/\]:|\[\^|\r(?!\n)/.test(text.slice(start))) return [text];
  const batches = prefix ? prefix.batches.slice(0, -1) : [];
  let fence = '';
  let blank = false;
  let hasBlock = false;
  const lines = /[^\n]*(?:\n|$)/g;
  lines.lastIndex = start;
  for (const match of text.matchAll(lines)) {
    const line = match[0];
    if (fence) {
      const close = /^ {0,3}(`+|~+|\$+)[ \t]*\r?\n?$/.exec(line)?.[1];
      if (close?.startsWith(fence)) fence = '';
      continue;
    }
    if (/^[ \t\r\n]*$/.test(line)) {
      blank = hasBlock;
      continue;
    }
    if (blank && match.index - start >= minimumBatch && !/^[\s*+\d-]/.test(line)) {
      batches.push(text.slice(start, match.index));
      start = match.index;
    }
    // '< 0.5' and '<=' cannot open HTML. Keep batching comparison-heavy
    // reports while leaving tags, comments and processing instructions intact.
    if (/<[a-zA-Z!?/]/.test(line) || /^\s+(`{3,}|~{3,}|\${2,})/.test(line)) break;
    blank = false;
    hasBlock = true;
    const marker = /^(`{3,}|~{3,}|\${2,})/.exec(line)?.[1];
    if (marker && (marker.startsWith('~') || !line.slice(marker.length).includes(marker[0]!)))
      fence = marker;
  }
  batches.push(text.slice(start));
  return batches;
}

type Element = NonNullable<ExtraProps['node']>;

// GFM may already have converted the middle of a still-growing link
// destination to an autolink. Show just the label until remark owns it.
function pendingLink(source: string) {
  const middle = source.lastIndexOf('](');
  if (middle < 1) return;
  const start = source.lastIndexOf('[', middle);
  if (start < 0 || middle - start > 256 || source[start - 1] === '\\') return;
  const label = source.slice(start + 1, middle);
  if (!label || /[\n\r\]\\`]/.test(label)) return;
  const address = source.slice(middle + 2);
  if (
    !/^https?:\/\/[^\s()[\]\\`"<>]*$/i.test(address) &&
    !['https://', 'http://'].some((prefix) => prefix.startsWith(address.toLowerCase()))
  )
    return;
  return { label, start, end: middle + 2 };
}

function showLabel(
  node: Element,
  source: string,
  link: NonNullable<ReturnType<typeof pendingLink>>,
) {
  const line = source.lastIndexOf('\n', link.start) + 1;
  const index = node.children.findLastIndex((child, i) => {
    if (child.type !== 'text') return false;
    if (child.position)
      return child.position.start.offset! <= link.start && child.position.end.offset! >= link.end;
    // remark-breaks can leave a br, a synthetic newline, then an unpositioned
    // text node. Accept it only when the original final line is an exact match.
    const br = node.children[i - 2];
    const separator = node.children[i - 1];
    return (
      line > 0 &&
      br?.type === 'element' &&
      br.tagName === 'br' &&
      separator?.type === 'text' &&
      separator.value === '\n' &&
      line + child.value.length >= link.end
    );
  });
  const child = node.children[index];
  if (child?.type !== 'text') return false;
  const start = child.position?.start.offset ?? line;
  const end = child.position?.end.offset ?? node.children[index + 1]?.position?.start.offset;
  if (child.value !== source.slice(start, end)) return false;
  const prefix = source.slice(start, link.start);
  // A link-like string inside unfinished inline code is source text.
  if (prefix.includes('`')) return false;
  node.children.splice(index);
  const lead = prefix.endsWith('!') ? prefix.slice(0, -1) : prefix;
  if (lead) node.children.push({ type: 'text', value: lead });
  node.children.push({
    type: 'element',
    tagName: 'span',
    properties: { className: ['stream-link-label'] },
    children: [{ type: 'text', value: link.label }],
  });
  return true;
}

function previewDisplayMath(node: Element, source: string) {
  const child = node.children[0];
  if (
    child?.type !== 'element' ||
    !Array.isArray(child.properties.className) ||
    !child.properties.className.includes('math-display')
  )
    return;
  const raw = source.slice(node.position?.start.offset, node.position?.end.offset);
  const fence = /^\${2,}/.exec(raw)?.[0];
  if (!fence || /\n {0,3}(\${2,})[ \t]*\r?\n?$/.exec(raw)?.[1]?.startsWith(fence)) return;
  // Avoid announcing a red parse error for every unfinished fraction or macro.
  node.tagName = 'div';
  node.properties = { className: ['stream-math-source'] };
  node.children = child.children;
}

/** Preview the active block in the syntax tree. Never edit source, executable
 * code, link targets, previous blocks or the committed reply. */
export function rehypeStreamingTail() {
  return (tree: { children: readonly { type: string }[] }, file: { value: unknown }) => {
    const source = String(file.value);
    const link = pendingLink(source);
    let node = tree.children.at(-1) as Element['children'][number] | undefined;
    if (node?.type === 'element' && previewTableHead(node, source)) return;
    while (node?.type === 'element') {
      if (node.tagName === 'pre') return previewDisplayMath(node, source);
      if (node.tagName === 'code') return;
      if (node.tagName === 'a') {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        // Keep explicit links actionable. A raw URL, including a host that
        // currently ends in a period, may still grow on the next frame.
        if (
          start !== undefined &&
          end !== undefined &&
          !['[', '<'].includes(source.charAt(start)) &&
          /^[.,:;!?*]*$/.test(source.slice(end))
        ) {
          node.tagName = 'span';
          node.properties = {};
        }
        return;
      }
      if (link && showLabel(node, source, link)) return;
      // Tables and lists have synthetic newlines and empty trailing cells.
      const index = node.children.findLastIndex((child) =>
        child.type === 'text'
          ? !!child.position || !!child.value.trim()
          : child.type !== 'element' || child.tagName !== 'td' || !!child.children.length,
      );
      let tail = node.children[index];
      if (tail?.type === 'text' && /^[.,:;!?*]+$/.test(tail.value)) {
        const previous = node.children[index - 1];
        if (previous?.type === 'element' && previous.tagName === 'a') tail = previous;
      }
      if (tail?.type !== 'text') {
        node = tail;
        continue;
      }
      // Escapes and character references change literal lengths. Leave them as remark parsed them.
      if (source.slice(tail.position?.start.offset) !== tail.value) return;
      const match = /(\*\*|`)([^\s*`][^*`]*)(\*?)$/.exec(tail.value);
      if (!match || /[\\*`\w]/.test(tail.value.charAt(match.index - 1))) return;
      const bold = match[1] === '**';
      if (!bold && match[3]) return;
      const before = tail.value.slice(0, match.index);
      node.children.splice(
        index,
        1,
        ...(before ? [{ type: 'text' as const, value: before }] : []),
        {
          type: 'element',
          tagName: bold ? 'strong' : 'code',
          properties: {},
          children: [{ type: 'text', value: match[2]! }],
        },
      );
      return;
    }
  };
}
