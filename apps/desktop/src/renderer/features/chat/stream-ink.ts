// Tint only newly appended prose. Highlight ranges change neither the Markdown
// tree nor the user's selection, and a second conversation can stream alongside it.
const fresh = 'horae-stream-fresh';
const settling = 'horae-stream-settling';
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function tint(name: string, range: StaticRange) {
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  highlight.add(range);
  CSS.highlights.set(name, highlight);
  return () => {
    highlight.delete(range);
    if (!highlight.size && CSS.highlights.get(name) === highlight) CSS.highlights.delete(name);
  };
}

// A list or a quoted paragraph ends in a synthetic newline in GFM. Ignore
// that separator, but never walk back through an opaque block or a link.
function proseTail(root: HTMLElement) {
  let node: ChildNode | null = root.lastChild;
  while (
    node instanceof HTMLElement &&
    node.matches('p, ul, ol, li, blockquote, strong, em, del, h1, h2, h3, h4, h5, h6')
  ) {
    node = node.lastChild;
    while (node instanceof Text && !node.data.trim()) node = node.previousSibling;
  }
  return node instanceof Text ? node : undefined;
}

export function inkOffsets(data: string, previousLength: number, source: string, styled: boolean) {
  let end = source.length;
  // Closing punctuation belongs to Markdown. A token containing only closing
  // markers must not reanimate characters the reader has already seen.
  if (!source.endsWith(data.slice(-1))) {
    while (end > previousLength && /[\t\r\n ]/.test(source.charAt(end - 1))) end--;
    if (styled) {
      for (let n = 0; n < 3 && end > previousLength && /[*_~]/.test(source.charAt(end - 1)); n++)
        end--;
    }
  }
  if (end <= previousLength || !data) return;
  const suffix = data.slice(previousLength - end);
  if (!source.endsWith(suffix, end) || !suffix.trim()) return;
  // Work backwards by grapheme, including joined emoji and combining marks.
  const graphemes = segmenter.segment(data);
  const limit = data.length - suffix.length;
  let first = data.length,
    cut = data.length;
  for (let count = 0; count < 12 && first > limit; count++) {
    const start = graphemes.containing(first - 1)?.index;
    if (start === undefined || start < limit) break;
    first = start;
    if (count < 4) cut = first;
  }
  if (first < data.length) return { first, cut };
}

export function showNewText(id: string, previous: string, text: string) {
  const added = text.length - previous.length;
  if (
    added <= 0 ||
    added > 160 ||
    !text.startsWith(previous) ||
    typeof Highlight === 'undefined' ||
    !CSS.highlights ||
    document.documentElement.dataset.motion === 'reduced' ||
    window.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)').matches
  )
    return;

  const root = document.getElementById(id);
  const node = root && proseTail(root);
  if (!node) return;
  const offsets = inkOffsets(
    node.data,
    previous.length,
    text,
    !!node.parentElement?.matches('strong, em, del'),
  );
  if (!offsets) return;
  const { first, cut } = offsets;
  const range = (from: number, to: number) =>
    new StaticRange({
      startContainer: node,
      startOffset: from,
      endContainer: node,
      endOffset: to,
    });
  const tail = range(cut, node.length);
  let clearTail = tint(fresh, tail);
  const clearLead = first !== cut ? tint(settling, range(first, cut)) : undefined;
  const advance = window.setTimeout(() => {
    clearLead?.();
    clearTail();
    clearTail = tint(settling, tail);
  }, 65);
  const finish = window.setTimeout(() => clearTail(), 150);
  return () => {
    window.clearTimeout(advance);
    window.clearTimeout(finish);
    clearLead?.();
    clearTail();
  };
}
