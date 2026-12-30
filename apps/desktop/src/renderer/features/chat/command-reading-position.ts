import { useLayoutEffect, useRef, type RefObject } from 'react';
import { viewportOffset } from '../../scroll-geometry.js';
import type { Channel } from './command-log.js';
import { lineTop } from './reading-anchor.js';

type Position = {
  page: string;
  x: number;
  y: number;
  atEnd: boolean;
  line?: { at: number; top: number };
};

function sample(view: HTMLPreElement, wrapped: boolean, place: Position) {
  if (!wrapped) place.x = view.scrollLeft;
  place.y = view.scrollTop;
  place.atEnd = place.y > 0 && view.scrollHeight - view.clientHeight - place.y <= 1;
  delete place.line;
  if (!place.y || place.atEnd) return;
  const box = view.getBoundingClientRect();
  const scale = view.currentCSSZoom || 1;
  const point = view.ownerDocument.caretRangeFromPoint?.(
    box.left + 5 * scale,
    box.top + Math.min(24 * scale, box.height / 3),
  );
  const text = view.firstChild;
  if (!(text instanceof Text) || point?.startContainer !== text) return;
  const at = Math.min(point.startOffset, text.length - 1);
  const top = at >= 0 ? lineTop(text, at) : undefined;
  if (top !== undefined) place.line = { at, top: viewportOffset(view, top) };
}

function restore(view: HTMLPreElement, wrapped: boolean, place: Position) {
  const text = view.firstChild;
  const { line } = place;
  const top = line && text instanceof Text ? lineTop(text, line.at) : undefined;
  view.scrollTop = place.atEnd
    ? view.scrollHeight
    : line && top !== undefined
      ? view.scrollTop + viewportOffset(view, top) - line.top
      : place.y;
  if (!wrapped) view.scrollLeft = place.x;
}

/** A log page has a single text node. Save one character and the unwrapped
 * horizontal position per channel. No page contents, live ranges or history. */
export function useCommandReadingPosition(
  log: RefObject<HTMLPreElement | null>,
  channel: Channel,
  page: string,
  ready: boolean,
  wrapped: boolean,
) {
  const places = useRef<Partial<Record<Channel, Position>>>({});
  const remember = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const view = log.current;
    const prior = places.current[channel];
    const place = prior?.page === page ? prior : { page, x: 0, y: 0, atEnd: false };
    places.current[channel] = place;
    if (!view || !ready) return;
    let width = view.clientWidth,
      height = view.clientHeight;
    restore(view, wrapped, place);
    // Wrapping replaces the horizontally panned fragment with a new left
    // edge. A subsequent resize should keep that visible fragment in place.
    if (wrapped && place.line && height) sample(view, wrapped, place);
    let x = view.scrollLeft,
      y = view.scrollTop;
    const scroll = () => {
      if (!view.clientHeight || view.clientWidth !== width || view.clientHeight !== height) return;
      if (x === view.scrollLeft && y === view.scrollTop) return;
      sample(view, wrapped, place);
      x = view.scrollLeft;
      y = view.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      if (!view.clientHeight || (width === view.clientWidth && height === view.clientHeight))
        return;
      width = view.clientWidth;
      height = view.clientHeight;
      restore(view, wrapped, place);
      x = view.scrollLeft;
      y = view.scrollTop;
    });
    observer.observe(view);
    remember.current = scroll;
    view.addEventListener('scroll', scroll, { passive: true });
    return () => {
      observer.disconnect();
      view.removeEventListener('scroll', scroll);
      remember.current = undefined;
    };
  }, [log, channel, page, ready, wrapped]);
  return () => remember.current?.();
}
