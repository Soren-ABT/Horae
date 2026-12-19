/** A visual line is a better reference than scrollTop after the reader resizes a panel.
 * Keep a fixed point, not a live Range: inserting/removing DOM nodes mutates live ranges.
 * Retain a containing block as the fallback when Markdown replaces a text node. */
type ReadingAnchor = {
  block: HTMLElement;
  offset: number;
  line?: { text: Text; at: number; offset: number };
};

function lineTop(text: Text, at: number) {
  if (!text.isConnected || at >= text.length) return;
  const range = document.createRange();
  range.setStart(text, at);
  range.setEnd(text, at + 1);
  return range.getClientRects()[0]?.top;
}

export function locateReadingLine(view: HTMLElement): ReadingAnchor | undefined {
  if (view.scrollTop < 2) return;
  const rect = view.getBoundingClientRect();
  const column = view.firstElementChild?.getBoundingClientRect();
  if (!column) return;
  const x = column.left + column.width * 0.43;
  const target = document.caretRangeFromPoint?.(x, rect.top + 45);
  const text = target?.startContainer;
  if (text instanceof Text && target && view.contains(text)) {
    const block = text.parentElement?.closest<HTMLElement>(
      '.chat-content :is(p,li,h1,h2,h3,h4,h5,h6,pre,tr), .chat-prose, .flow-head, .activity-inline-main',
    );
    if (block && !block.closest('dialog')) {
      const at = Math.min(target.startOffset, text.length - 1);
      const top = at >= 0 ? lineTop(text, at) : undefined;
      const offset = block.getBoundingClientRect().top - rect.top;
      if (top !== undefined && top >= rect.top - 5 && top <= rect.top + 100)
        return { block, offset, line: { text, at, offset: top - rect.top } };
    }
  }
  for (const block of view.firstElementChild!.children) {
    if (!(block instanceof HTMLElement)) continue;
    const box = block.getBoundingClientRect();
    if (box.height && box.bottom >= rect.top + 30) return { block, offset: box.top - rect.top };
  }
}

export function restoreReadingLine(view: HTMLElement, anchor?: ReadingAnchor) {
  if (!anchor || !view.contains(anchor.block) || !anchor.block.getClientRects().length) return;
  const { block, offset, line } = anchor;
  const top = line && block.contains(line.text) ? lineTop(line.text, line.at) : undefined;
  const delta =
    (top !== undefined && line ? top - line.offset : block.getBoundingClientRect().top - offset) -
    view.getBoundingClientRect().top;
  if (Math.abs(delta) >= 0.9) view.scrollTop += delta;
}
