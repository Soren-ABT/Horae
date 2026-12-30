/**
 * DOMRect coordinates already include CSS zoom. scrollTop, scrollBy, CSS
 * insets and clientHeight all use logical pixels in the scrolling element.
 * Keep subpixel precision until the browser applies the final scroll.
 */
export function viewportOffset(view: HTMLElement, screenY: number): number {
  return (screenY - view.getBoundingClientRect().top) / (view.currentCSSZoom || 1);
}
