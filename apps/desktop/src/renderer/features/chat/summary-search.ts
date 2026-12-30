import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { watchReadingTarget } from '../../reading-target.js';

// Match across styled text without changing the Markdown tree. Keep offsets,
// not one live DOM range per hit in a potentially very long summary.
export function findSummaryMatches(root: HTMLElement, query: string) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const spans: { node: Text; start: number }[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (
      !(node instanceof Text) ||
      !node.length ||
      node.parentElement?.closest('button,dialog.chat-table-dialog,[hidden],[aria-hidden="true"]')
    )
      continue;
    spans.push({ node, start: text.length });
    text += node.data;
  }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const hits = query ? Array.from(text.matchAll(pattern), (m) => m.index) : [];
  const point = (at: number) => {
    let left = 0,
      right = spans.length;
    while (left + 1 < right) {
      const mid = (left + right) >>> 1;
      if (spans[mid]!.start <= at) left = mid;
      else right = mid;
    }
    const { node, start } = spans[left]!;
    return { node, offset: at - start };
  };
  return {
    count: hits.length,
    rangeAt(index: number) {
      const at = hits[index]!;
      const a = point(at);
      const b = point(at + query.length - 1);
      if (
        !a.node.isConnected ||
        !b.node.isConnected ||
        a.offset >= a.node.length ||
        b.offset >= b.node.length
      )
        return;
      const range = document.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset + 1);
      return range;
    },
  };
}
export function useSummarySearch(
  container: RefObject<HTMLDivElement | null>,
  query: string,
  source: boolean,
) {
  const [matches, setMatches] = useState<ReturnType<typeof findSummaryMatches>>();
  const [index, setIndex] = useState(0);
  const tracking = useRef(false);
  const previous = useRef<{ query: string; count: number } | null>(null);
  useLayoutEffect(() => {
    if (!query || !container.current) {
      previous.current = null;
      tracking.current = false;
      setMatches(undefined);
      return;
    }
    let timer = 0;
    function refresh(reset: boolean) {
      timer = 0;
      if (!container.current) return;
      const data = findSummaryMatches(container.current, query);
      if (reset) tracking.current = true;
      // Switching between the same text in the two reading modes keeps the
      // occurrence number when Markdown exposes the same number of matches.
      const keep =
        !reset || (previous.current?.query === query && previous.current.count === data.count);
      previous.current = { query, count: data.count };
      setIndex((old) => (keep ? Math.max(0, Math.min(old, data.count - 1)) : 0));
      setMatches(data);
    }
    refresh(true);
    const observer = new MutationObserver(() => {
      if (!timer) timer = window.setTimeout(() => refresh(false), 120);
    });
    observer.observe(container.current, { childList: true, subtree: true, characterData: true });
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [query, source, container]);
  useLayoutEffect(() => {
    const view = container.current;
    if (!view || !matches?.count) return;
    const range = matches.rangeAt(index);
    if (!range || !view.contains(range.startContainer)) return;
    const release = tracking.current
      ? watchReadingTarget(
          view,
          range,
          () => {
            tracking.current = false;
          },
          () => view.clientHeight * 0.32,
        )
      : undefined;
    if (typeof Highlight === 'undefined' || !CSS.highlights) return release;
    const highlights = new Highlight();
    for (let i = Math.max(0, index - 250); i < Math.min(matches.count, index + 251); i++) {
      const other = matches.rangeAt(i);
      if (other) highlights.add(other);
    }
    const active = new Highlight(range);
    active.priority = 1;
    CSS.highlights.set('horae-summary-match', highlights);
    CSS.highlights.set('horae-summary-current', active);
    return () => {
      release?.();
      if (CSS.highlights.get('horae-summary-match') === highlights)
        CSS.highlights.delete('horae-summary-match');
      if (CSS.highlights.get('horae-summary-current') === active)
        CSS.highlights.delete('horae-summary-current');
    };
  }, [matches, index, container]);
  const advance = (direction: number) => {
    if (!matches?.count) return;
    tracking.current = true;
    setIndex((old) => (old + direction + matches.count) % matches.count);
    if (matches.count === 1) setMatches({ ...matches });
  };
  return { count: matches?.count ?? 0, index, advance };
}
