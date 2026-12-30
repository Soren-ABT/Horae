import { describe, expect, it, vi } from 'vitest';
import {
  bindTranscriptReturn,
  returnFocusClearance,
  jumpToLatest,
} from '../apps/desktop/src/renderer/features/chat/transcript-return.js';

describe('keyboard focus near the floating return action', () => {
  const cover = {
    getBoundingClientRect: () => ({ top: 440, bottom: 480, left: 200, right: 320 }),
  } as HTMLElement;
  function clearance(rects: Partial<DOMRect>[], top = 200, zoom = 1.25) {
    const view = {
      scrollTop: top,
      scrollHeight: 1200,
      clientHeight: 400,
      currentCSSZoom: zoom,
    } as HTMLElement;
    const target = { getClientRects: () => rects } as unknown as HTMLElement;
    return returnFocusClearance(view, target, cover);
  }
  const link = { left: 225, right: 301, top: 443, bottom: 465 };
  it('moves only the intersecting line in logical scroll units', () => {
    const another = { left: 12, right: 160, top: 465, bottom: 487 };
    expect(clearance([link, another])).toEqual({ scrollTop: 228 });
    expect(clearance([link], 200, 1)).toEqual({ scrollTop: 233 });
    expect(clearance([another])).toBeUndefined();
    expect(clearance([{ ...link, top: 402, bottom: 428 }])).toBeUndefined();
    expect(clearance([{ ...link, top: 480, bottom: 500 }])).toBeUndefined();
    expect(clearance([])).toBeUndefined();
  });
  it('keeps a reader detached near the bottom without scrolling back', () => {
    expect(clearance([link], 785)).toEqual({ lift: 37.6 });
    expect(clearance([link], 797)).toEqual({ lift: 37.6 });
  });
});

function transcript() {
  const inside = { value: 'same' };
  const outside = { value: 'other' };
  const selection = {
    isCollapsed: true,
    anchorNode: inside,
    anchorOffset: 0,
    focusNode: inside,
    focusOffset: 4,
  };
  const doc = Object.assign(new EventTarget(), { getSelection: () => selection });
  const element = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    scrollHeight: 1200,
    scrollTop: 200,
    focus: vi.fn(),
    isContentEditable: false,
    contains: (node: typeof inside) => node !== outside,
  });
  const view = element as unknown as HTMLElement;
  const returned = vi.fn();
  const binding = bindTranscriptReturn(view, returned);
  const key = (options: Partial<KeyboardEvent> = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'End',
      ...options,
    });
    view.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const change = () => doc.dispatchEvent(new Event('selectionchange'));
  return { view, element, selection, outside, returned, key, change, ...binding };
}

describe('return to the latest transcript', () => {
  it.each([false, true])('uses End only in a live, focused viewport (Ctrl = %s)', (ctrlKey) => {
    const { key, element, returned, unbind } = transcript();
    expect(key({ ctrlKey })).toBe(true);
    expect(element.scrollTop).toBe(1200);
    expect(element.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(returned).toHaveBeenCalledWith(1200);
    unbind();
    expect(key()).toBe(false);
  });

  it('leaves native selection, composing and editing shortcuts alone', () => {
    const { key, element, selection, returned, unbind } = transcript();
    for (const event of [
      { key: 'Home' },
      { shiftKey: true },
      { metaKey: true },
      { altKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { ctrlKey: true, shiftKey: true },
    ])
      expect(key(event)).toBe(false);
    element.isContentEditable = true;
    expect(key()).toBe(false);
    element.isContentEditable = false;
    selection.isCollapsed = false;
    expect(key()).toBe(false);
    expect(key({ ctrlKey: true })).toBe(false);
    expect(returned).not.toHaveBeenCalled();
    expect(element.scrollTop).toBe(200);
    unbind();
  });

  it('accepts only the exact existing selection on explicit return, never a later range', () => {
    const { view, selection, selecting, change, outside, unbind } = transcript();
    selection.isCollapsed = false;
    expect(selecting()).toBe(true);
    jumpToLatest(view);
    change();
    expect(selecting()).toBe(false);
    expect(selection.isCollapsed).toBe(false);
    selection.anchorOffset++;
    expect(selecting()).toBe(true);
    jumpToLatest(view);
    selection.focusOffset++;
    change();
    expect(selecting()).toBe(true);
    jumpToLatest(view);
    selection.anchorNode = { value: 'same' };
    change();
    expect(selecting()).toBe(true);
    jumpToLatest(view);
    selection.isCollapsed = true;
    change();
    selection.isCollapsed = false;
    expect(selecting()).toBe(true);
    selection.focusNode = outside;
    expect(selecting()).toBe(false);
    unbind();
  });

  it('does not direct a stale button to a detached viewport or another conversation', () => {
    const first = transcript();
    const second = transcript();
    first.unbind();
    jumpToLatest(null);
    jumpToLatest(first.view);
    expect(first.returned).not.toHaveBeenCalled();
    expect(second.returned).not.toHaveBeenCalled();
    jumpToLatest(second.view);
    expect(second.returned).toHaveBeenCalledOnce();
    second.unbind();
    jumpToLatest(second.view);
    expect(second.returned).toHaveBeenCalledOnce();
  });
});
