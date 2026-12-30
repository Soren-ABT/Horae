import { useLayoutEffect, useRef } from 'react';
import { viewportOffset } from '../../scroll-geometry.js';

function revealSelection(list: HTMLElement) {
  const row = list.querySelector<HTMLElement>('[aria-selected=true]');
  if (!row) {
    list.scrollTop = 0;
    return;
  }
  const box = row.getBoundingClientRect();
  const above = viewportOffset(list, box.top);
  const below = viewportOffset(list, box.bottom) - list.clientHeight;
  // Leave a pixel for fractional rounding at non-integer UI scales.
  if (above < 0) list.scrollTop += Math.floor(above) - 1;
  else if (below > 0) list.scrollTop += Math.ceil(below) + 1;
}

export function useCommandGeometry(
  open: boolean,
  selected: number,
  query: string | undefined,
  source: string | undefined,
) {
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const rows = list.current;
    const panel = rows?.parentElement;
    const editor = field.current;
    const form = editor?.form;
    const column = form?.closest<HTMLElement>('.chat-main');
    if (!open || !rows || !panel || !form || !column || !editor) return;
    const update = () => {
      // The chat column can be clipped below both the titlebar and the
      // conversation header. Reserve the anchor gap and the top inset.
      const headroom = viewportOffset(column, form.getBoundingClientRect().top);
      const available = Math.max(52, Math.floor(headroom) - 18);
      panel.style.setProperty('--command-space', available + 'px');
      panel.toggleAttribute('data-tight', available < 146);
      revealSelection(rows);
      if (editor === document.activeElement && editor.selectionStart === editor.value.length)
        editor.scrollTop = editor.scrollHeight;
    };
    const observer = new ResizeObserver(update);
    for (const surface of [form, column, document.documentElement]) observer.observe(surface);
    update();
    return () => observer.disconnect();
  }, [open]);
  useLayoutEffect(() => {
    if (list.current) revealSelection(list.current);
  }, [selected, query, source]);
  return { list, field };
}
