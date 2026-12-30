import { viewportOffset } from '../../scroll-geometry.js';

/** A visual line is a better reference than scrollTop after the reader resizes a panel.
 * Keep a fixed point, not a live Range: inserting/removing DOM nodes mutates live ranges.
 * Retain a containing block as the fallback when Markdown replaces a text node. */
type ReadingAnchor = {
  block: HTMLElement;
  offset: number;
  line?: { text: Text; at: number; offset: number };
};
export type ReadingPlace = { host: HTMLElement; top: number; point: ReadingAnchor };

export function lineTop(text: Text, at: number) {
  if (!text.isConnected || at >= text.length) return;
  const range = text.ownerDocument.createRange();
  range.setStart(text, at);
  range.setEnd(text, at + 1);
  return range.getClientRects()[0]?.top;
}

export function locateReadingLine(
  view: HTMLElement,
  code?: HTMLPreElement,
): ReadingAnchor | undefined {
  if (view.scrollTop < 2) return;
  const rect = view.getBoundingClientRect();
  const column = view.firstElementChild?.getBoundingClientRect();
  if (!column) return;
  const scale = view.currentCSSZoom || 1;
  // A long string can wrap below the identifier on its own line. Prefer the
  // first visible token when switching a code block's wrap setting.
  const x = code
    ? code.getBoundingClientRect().left +
      (parseFloat(getComputedStyle(code).paddingLeft) + 3) * scale
    : column.left + column.width * 0.43;
  const target = view.ownerDocument.caretRangeFromPoint?.(x, rect.top + 45 * scale);
  const text = target?.startContainer;
  if (text instanceof Text && target && view.contains(text)) {
    const block = text.parentElement?.closest<HTMLElement>(
      '.chat-content :is(p,li,h1,h2,h3,h4,h5,h6,pre,tr), .chat-prose, .flow-head, .activity-inline-main',
    );
    if (block && !block.closest('dialog')) {
      const at = Math.min(target.startOffset, text.length - 1);
      const top = at >= 0 ? lineTop(text, at) : undefined;
      const offset = viewportOffset(view, block.getBoundingClientRect().top);
      if (top !== undefined && top >= rect.top - 5 * scale && top <= rect.top + 100 * scale)
        return { block, offset, line: { text, at, offset: viewportOffset(view, top) } };
    }
  }
  for (const block of view.firstElementChild!.children) {
    if (!(block instanceof HTMLElement)) continue;
    const box = block.getBoundingClientRect();
    if (box.height && box.bottom >= rect.top + 30 * scale)
      return { block, offset: viewportOffset(view, box.top) };
  }
}

export function restoreReadingLine(view: HTMLElement, anchor?: ReadingAnchor) {
  if (!anchor || !view.contains(anchor.block) || !anchor.block.getClientRects().length)
    return false;
  const { block, offset, line } = anchor;
  const top = line && block.contains(line.text) ? lineTop(line.text, line.at) : undefined;
  const delta =
    top !== undefined && line
      ? viewportOffset(view, top) - line.offset
      : viewportOffset(view, block.getBoundingClientRect().top) - offset;
  if (Math.abs(delta) >= 0.9) view.scrollTop += delta;
  return true;
}

/** A delayed receipt can move the reader's line even when the panel width is
 * unchanged. Reuse the same point during layout churn, but never replay a stale
 * point across a reader's scroll, even before its scroll event is delivered. */
export function trackReadingLine(view: HTMLElement, active: () => boolean, saved?: ReadingPlace) {
  let frame = 0;
  const previous = saved?.host === view ? saved : undefined;
  let sampledTop = previous?.top ?? 0;
  let point = previous?.point;
  const clear = () => {
    point = undefined;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
  const remember = () => {
    if (frame || !active() || (point && sampledTop === view.scrollTop)) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!active() || !view.clientHeight) return;
      sampledTop = view.scrollTop;
      point = locateReadingLine(view);
    });
  };
  const restore = (end: number) => {
    if (!point || !active()) return;
    // The browser may clamp the old offset to a shorter layout before ResizeObserver.
    if (Math.abs(view.scrollTop - Math.min(sampledTop, end)) > 0.9) return;
    if (!restoreReadingLine(view, point)) point = undefined;
    sampledTop = view.scrollTop;
  };
  const pause = (): ReadingPlace | undefined => {
    // A retained React Activity detaches effects while keeping its DOM and
    // state. Hand back a single position, never a timer or a live Range.
    const saved = active() && point ? { host: view, top: sampledTop, point } : undefined;
    clear();
    return saved;
  };
  return { clear, remember, restore, pause };
}
