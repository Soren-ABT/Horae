import { useLayoutEffect, useRef } from 'react';
import { locateReadingLine, restoreReadingLine } from './reading-anchor.js';

/** A sticky code toolbar can be thousands of pixels below the start of its
 * block. On explicit wrap/fold, preserve the reading line or the control itself
 * before paint. The transcript still owns ordinary tail following. */
export function useCodeReadingPosition(wrapped: boolean, hidden: boolean) {
  const pending = useRef<(() => void) | undefined>(undefined);
  const left = useRef(0);
  useLayoutEffect(() => {
    const restore = pending.current;
    pending.current = undefined;
    restore?.();
  }, [wrapped, hidden]);
  return (button: HTMLButtonElement, action: 'fold' | 'wrap') => {
    const block = button.closest<HTMLElement>('.code-block');
    const code = block?.querySelector('pre');
    if (!block || !code) return;
    const view = block.closest<HTMLElement>('.chat-scroll,.side-chat-scroll');
    const reading =
      view && !block.closest('dialog') && view.scrollHeight - view.clientHeight - view.scrollTop > 2
        ? view
        : null;
    if (action === 'wrap') {
      if (!wrapped && !hidden) left.current = code.scrollLeft;
      const point = reading && !hidden ? locateReadingLine(reading, code) : undefined;
      pending.current = () => {
        if (wrapped && !hidden) code.scrollLeft = left.current;
        if (reading && point && block.contains(point.block)) restoreReadingLine(reading, point);
      };
    } else if (reading && !hidden) {
      const top = button.getBoundingClientRect().top;
      pending.current = () => {
        if (reading.contains(button))
          reading.scrollTop +=
            (button.getBoundingClientRect().top - top) / (reading.currentCSSZoom || 1);
      };
    }
  };
}
