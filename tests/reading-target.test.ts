import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchReadingTarget } from '../apps/desktop/src/renderer/reading-target.js';

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const observed = new Set<Element>();
  const release = vi.fn();
  const disconnect = vi.fn(() => observed.clear());
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe(element: Element) {
        observed.add(element);
      }
      disconnect = disconnect;
    },
  );
  const geometry = { documentY: 5400, visible: true };
  const port = Object.assign(new EventTarget(), {
    currentCSSZoom: 1.25,
    clientWidth: 500,
    clientHeight: 600,
    scrollTop: 0,
    scrollHeight: 12000,
    getBoundingClientRect: () => ({ top: 143 }),
  });
  const target = {
    getClientRects: () => (geometry.visible ? [{}] : []),
    getBoundingClientRect: () => ({
      top: 143 + (geometry.documentY - port.scrollTop) * port.currentCSSZoom,
    }),
  } as unknown as Range;
  const toolbar = {} as Element;
  const stop = watchReadingTarget(
    port as unknown as HTMLElement,
    target,
    release,
    () => port.clientHeight / 3,
    [toolbar, null],
  );
  return {
    port,
    geometry,
    observed,
    release,
    disconnect,
    resize,
    stop,
    scroll: () => port.dispatchEvent(new Event('scroll')),
  };
}

describe('reading a requested search match', () => {
  it('converts viewport coordinates and follows the final measured width', () => {
    const { port, geometry, observed, resize, stop, release } = fixture();
    expect(observed.size).toBe(2);
    expect(port.scrollTop).toBeCloseTo(5200);
    port.clientWidth = 340;
    geometry.documentY = 11300;
    resize();
    expect(port.scrollTop).toBeCloseTo(11100);
    expect(release).not.toHaveBeenCalled();
    stop();
    expect(observed.size).toBe(0);
  });

  it('allows Chromium to adjust the scroll anchor before notifying resize', () => {
    const { port, geometry, resize, scroll, release } = fixture();
    for (const zoom of [0.9, 1, 1.1, 1.25, 0.9, 1]) {
      port.currentCSSZoom = zoom;
      port.scrollTop += 230;
      scroll();
      expect(port.scrollTop).toBeCloseTo(5200);
      geometry.documentY += 300;
      port.clientHeight -= 30;
      port.scrollTop -= 85;
      scroll();
      resize();
      expect(port.scrollTop).toBeCloseTo(geometry.documentY - port.clientHeight / 3);
      geometry.documentY = 5400;
      port.clientHeight = 600;
      resize();
    }
    expect(release).not.toHaveBeenCalled();
  });

  it('ignores fractional rounding, then yields when the reader scrolls', () => {
    const { port, resize, scroll, release, disconnect, stop } = fixture();
    port.scrollTop += 0.8;
    scroll();
    expect(release).not.toHaveBeenCalled();
    port.scrollTop = 265;
    scroll();
    port.currentCSSZoom = 0.9;
    resize();
    scroll();
    expect(port.scrollTop).toBe(265);
    expect(release).toHaveBeenCalledTimes(1);
    stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('ignores hidden and detached targets and cancels late notifications', () => {
    const { port, geometry, resize, scroll, release, stop } = fixture();
    geometry.visible = false;
    geometry.documentY = 6400;
    resize();
    expect(port.scrollTop).toBeCloseTo(5200);
    port.clientHeight = 0;
    port.scrollTop = 0;
    scroll();
    expect(release).not.toHaveBeenCalled();
    stop();
    port.clientHeight = 500;
    geometry.visible = true;
    resize();
    scroll();
    expect(port.scrollTop).toBe(0);
    expect(release).not.toHaveBeenCalled();
  });
});
