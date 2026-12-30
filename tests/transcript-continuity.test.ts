import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackReadingLine } from '../apps/desktop/src/renderer/features/chat/reading-anchor.js';
import { createTranscriptMotion } from '../apps/desktop/src/renderer/features/chat/transcript-motion.js';
import {
  currentLandmark,
  outlineInset,
  type Landmark,
} from '../apps/desktop/src/renderer/features/chat/transcript-outline-model.js';

afterEach(() => vi.unstubAllGlobals());

function frames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let serial = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    callbacks.set(++serial, cb);
    return serial;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => callbacks.delete(id));
  let clock = performance.now();
  return {
    count: () => callbacks.size,
    step: () => {
      const ready = [...callbacks.values()];
      callbacks.clear();
      clock += 16;
      ready.forEach((cb) => cb(clock));
    },
  };
}

function motion() {
  const raf = frames();
  const reduced = { matches: false };
  vi.stubGlobal('window', { matchMedia: () => reduced });
  const selection = { isCollapsed: true, anchorNode: {}, focusNode: {} };
  const dataset = { motion: 'full' };
  const view = {
    ownerDocument: { documentElement: { dataset }, getSelection: () => selection },
    scrollTop: 400,
    scrollHeight: 1100,
    clientHeight: 600,
    contains: () => true,
  };
  const detach = vi.fn();
  const positions: number[] = [];
  const controller = createTranscriptMotion(
    view as unknown as HTMLElement,
    (position) => positions.push(position),
    detach,
  );
  return { ...controller, raf, positions, detach, view, reduced, selection, dataset };
}

describe('transcript motion ownership', () => {
  it('retargets growth without parallel frames and settles at the exact floor', () => {
    const { follow, raf, view, positions, detach } = motion();
    follow(500, true);
    raf.step();
    expect(view.scrollTop).toBeGreaterThan(400);
    expect(view.scrollTop).toBeLessThan(500);
    view.scrollHeight = 1125;
    follow(515, true);
    follow(525, true);
    expect(raf.count()).toBe(1);
    for (let i = 0; i < 30; i++) raf.step();
    expect(view.scrollTop).toBe(525);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(detach).not.toHaveBeenCalled();
    expect(raf.count()).toBe(0);
  });

  it.each(['selection', 'reader', 'reduced system', 'reduced app', 'stop', 'clamp'])(
    'reacts to %s during a live frame',
    (change) => {
      const { follow, raf, stop, view, detach, selection, reduced, dataset } = motion();
      follow(500, true);
      raf.step();
      if (change === 'selection') selection.isCollapsed = false;
      if (change === 'reader') view.scrollTop -= 13;
      if (change === 'reduced system') reduced.matches = true;
      if (change === 'reduced app') dataset.motion = 'reduced';
      if (change === 'stop') stop();
      if (change === 'clamp') {
        view.scrollHeight = 980;
        view.scrollTop = 380;
      }
      const previous = view.scrollTop;
      raf.step();
      expect(view.scrollTop).toBe(change.startsWith('reduced') ? 500 : previous);
      expect(detach).toHaveBeenCalledTimes(change === 'selection' || change === 'reader' ? 1 : 0);
      expect(raf.count()).toBe(0);
    },
  );

  it('keeps the exact selected marker when a code block follows a heading nearby', () => {
    const view = {
      getBoundingClientRect: () => ({ top: 77 }),
      scrollHeight: 2100,
      clientHeight: 600,
      scrollTop: 700,
    } as HTMLElement;
    const inset = outlineInset(view.clientHeight);
    const items: Landmark[] = [-70, inset + 0.7, inset + 45, 380].map((y) => ({
      node: { getBoundingClientRect: () => ({ top: 77 + y }) } as HTMLElement,
      kind: 'heading',
      label: 'section',
    }));
    expect(currentLandmark(view, items)).toBe(1);
    view.scrollTop = 1500;
    expect(currentLandmark(view, items)).toBe(3);
  });

  it.each([0.9, 1.1, 1.25])('uses logical insets for the marker at zoom %s', (zoom) => {
    const view = {
      getBoundingClientRect: () => ({ top: 77 }),
      scrollHeight: 2100,
      clientHeight: 600,
      currentCSSZoom: zoom,
      scrollTop: 700,
    } as HTMLElement;
    const items: Landmark[] = [-90, 34, 37, 190].map((y) => ({
      node: { getBoundingClientRect: () => ({ top: 77 + y * zoom }) } as HTMLElement,
      kind: 'heading',
      label: 'section',
    }));
    expect(currentLandmark(view, items)).toBe(1);
  });
});

describe('detached reading point', () => {
  it('only resumes a retained point in its original scrollport and cancels all pending frames', () => {
    const raf = frames();
    let blockTop = 250;
    const makeView = () =>
      ({
        scrollTop: 210,
        clientHeight: 510,
        contains: () => true,
        ownerDocument: {},
        getBoundingClientRect: () => ({ top: 0 }),
        firstElementChild: {
          children: [block],
          getBoundingClientRect: () => ({ left: 0, width: 600 }),
        },
      }) as unknown as HTMLElement;
    class Block {
      getBoundingClientRect() {
        const top = blockTop - host.scrollTop;
        return { top, bottom: top + 880, height: 880 };
      }
      getClientRects() {
        return [this.getBoundingClientRect()];
      }
    }
    vi.stubGlobal('HTMLElement', Block);
    vi.stubGlobal('Text', class Text {});
    const block = new Block();
    const host = makeView();
    const other = makeView();
    const tracking = trackReadingLine(host, () => true);
    tracking.remember();
    raf.step();
    const saved = tracking.pause();
    expect(saved?.top).toBe(210);
    blockTop += 180;
    const wrong = trackReadingLine(other, () => true, saved);
    wrong.restore(1500);
    expect(other.scrollTop).toBe(210);
    const resumed = trackReadingLine(host, () => true, saved);
    resumed.restore(1500);
    expect(host.scrollTop).toBe(390);
    host.scrollTop = 132;
    resumed.remember();
    expect(raf.count()).toBe(1);
    const pending = resumed.pause();
    expect(raf.count()).toBe(0);
    const manual = trackReadingLine(host, () => true, pending);
    manual.restore(1500);
    expect(host.scrollTop).toBe(132);
    const following = trackReadingLine(host, () => false, pending);
    expect(following.pause()).toBeUndefined();
  });

  it('compensates insertions and removals without replaying a stale manual scroll', () => {
    const raf = frames();
    let active = true;
    let blockTop = 400;
    let present = true;
    class Block {
      getBoundingClientRect() {
        return {
          top: blockTop - view.scrollTop,
          bottom: blockTop - view.scrollTop + 950,
          height: 950,
        };
      }
      getClientRects() {
        return present ? [this.getBoundingClientRect()] : [];
      }
    }
    vi.stubGlobal('HTMLElement', Block);
    vi.stubGlobal('Text', class Text {});
    const block = new Block();
    const view = {
      scrollTop: 360,
      clientHeight: 480,
      contains: () => present,
      ownerDocument: {},
      getBoundingClientRect: () => ({ top: 0 }),
      firstElementChild: {
        children: [block],
        getBoundingClientRect: () => ({ left: 0, width: 640 }),
      },
    };
    const point = trackReadingLine(view as unknown as HTMLElement, () => active);
    point.remember();
    point.remember();
    expect(raf.count()).toBe(1);
    raf.step();
    blockTop += 160;
    point.restore(1400);
    expect(view.scrollTop).toBe(520);
    point.remember();
    expect(raf.count()).toBe(0);
    blockTop -= 44;
    point.restore(1356);
    expect(view.scrollTop).toBe(476);
    view.scrollTop = 213;
    point.restore(1360);
    expect(view.scrollTop).toBe(213);
    point.remember();
    raf.step();
    active = false;
    point.restore(1360);
    expect(view.scrollTop).toBe(213);
    active = true;
    present = false;
    point.restore(1360);
    point.remember();
    expect(raf.count()).toBe(1);
    point.clear();
    expect(raf.count()).toBe(0);
  });
});
