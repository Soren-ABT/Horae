import { viewportOffset } from './scroll-geometry.js';

/** Keep a requested result visible as a panel settles or its scale changes.
 * An ordinary scroll hands control back to the reader until the next request. */
export function watchReadingTarget(
  view: HTMLElement,
  target: HTMLElement | Range,
  release: () => void,
  inset: () => number,
  layout: (Element | null | undefined)[] = [],
) {
  let expected = view.scrollTop;
  let zoom = 1,
    width = 0,
    height = 0;
  let stopped = false;
  const align = () => {
    if (stopped || !view.clientHeight || !target.getClientRects().length) return;
    zoom = view.currentCSSZoom || 1;
    width = view.clientWidth;
    height = view.clientHeight;
    const line = viewportOffset(view, target.getBoundingClientRect().top);
    view.scrollTop += line - inset();
    expected = view.scrollTop;
  };
  const resize = new ResizeObserver(align);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    resize.disconnect();
    view.removeEventListener('scroll', moved);
  };
  const moved = () => {
    if (!view.clientHeight) return;
    // Changing UI scale can move Chromium's scroll anchor before the new
    // reader width reaches ResizeObserver. Realign against the new geometry.
    if (
      (view.currentCSSZoom || 1) !== zoom ||
      view.clientWidth !== width ||
      view.clientHeight !== height
    ) {
      align();
      return;
    }
    const end = view.scrollHeight - view.clientHeight;
    if (Math.abs(view.scrollTop - Math.min(expected, end)) <= 1.25) return;
    release();
    stop();
  };
  align();
  resize.observe(view);
  for (const element of layout) if (element) resize.observe(element);
  view.addEventListener('scroll', moved, { passive: true });
  return stop;
}
