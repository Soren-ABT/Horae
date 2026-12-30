import { useLayoutEffect, useState, type RefObject } from 'react';
import { viewportOffset } from '../../scroll-geometry.js';

type Mark = { top: number; block?: number; offset?: number };
type Place = { source: boolean; formatted: Mark; raw: Mark };
export type ReadingPlaces = Map<string, Place>;

// Retain only geometry, scoped to the open conversation. A block anchor survives
// wrapping changes when a reader reopens on a differently sized screen.
function mark(view: HTMLElement, source: boolean): Mark {
  const top = view.scrollTop;
  const blocks = !source && top > 0 && view.querySelector('.chat-content')?.children;
  if (!blocks) return { top };
  const y = view.getBoundingClientRect().top;
  let lo = 0,
    hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid]!.getBoundingClientRect().bottom <= y) lo = mid + 1;
    else hi = mid;
  }
  const block = blocks[lo];
  return block
    ? { top, block: lo, offset: viewportOffset(view, block.getBoundingClientRect().top) }
    : { top };
}

function restore(view: HTMLElement, saved: Mark) {
  const block =
    saved.block === undefined ? null : view.querySelector('.chat-content')?.children[saved.block];
  view.scrollTop = block
    ? view.scrollTop + viewportOffset(view, block.getBoundingClientRect().top) - (saved.offset ?? 0)
    : saved.top;
}

export function useReadingPlace(
  viewport: RefObject<HTMLDivElement | null>,
  places: ReadingPlaces,
  keyId: string,
  source: boolean,
  hasOutline: boolean,
) {
  const [place] = useState<Place>(
    () => places.get(keyId) ?? { source, formatted: { top: 0 }, raw: { top: 0 } },
  );
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    places.delete(keyId);
    places.set(keyId, place);
    if (places.size > 32) places.delete(places.keys().next().value!);
    place.source = source;
    const mode = source ? 'raw' : 'formatted';
    const track = () => {
      if (view.clientHeight) place[mode] = mark(view, source);
    };
    // The outline is inserted after headings are measured. Restore once
    // again with the final column width, before the first visible frame.
    restore(view, place[mode]);
    view.addEventListener('scroll', track, { passive: true });
    return () => view.removeEventListener('scroll', track);
  }, [viewport, place, places, keyId, source, hasOutline]);
}
