import { useEffect, useRef, useState, type PointerEvent } from 'react';

export function sameQueueOrder(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}

export function moveQueueItem(order: string[], id: string, destination: number): string[] {
  const next = order.filter((entry) => entry !== id);
  next.splice(destination, 0, id);
  return next;
}

interface QueueDrag {
  id: string;
  pointer: number;
  startY: number;
  y: number;
  baseline: string[];
  order: string[];
  firstMovable: number;
  moved: boolean;
}

export function useQueueDrag(reorder: (order: string[], baseline: string[]) => void) {
  const list = useRef<HTMLOListElement>(null);
  const current = useRef<QueueDrag | null>(null);
  const frame = useRef(0);
  const [preview, setPreview] = useState<QueueDrag | null>(null);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function start(
    event: PointerEvent<HTMLButtonElement>,
    id: string,
    baseline: string[],
    firstMovable: number,
  ) {
    if (!list.current || current.current || event.button !== 0 || !event.isPrimary) return;
    list.current.setPointerCapture(event.pointerId);
    current.current = {
      id,
      pointer: event.pointerId,
      startY: event.clientY,
      y: event.clientY,
      baseline,
      order: baseline,
      firstMovable,
      moved: false,
    };
  }

  function update(firstMove = false) {
    const drag = current.current;
    const node = list.current;
    if (!drag?.moved || !node) return;
    const peers = Array.from(node.children).filter(
      (row) => (row as HTMLElement).dataset.queueId !== drag.id,
    );
    const index = peers.findIndex((row) => {
      const bounds = row.getBoundingClientRect();
      return drag.y < bounds.top + bounds.height / 2;
    });
    const destination = Math.max(drag.firstMovable, index === -1 ? peers.length : index);
    const order = moveQueueItem(drag.baseline, drag.id, destination);
    if (!firstMove && sameQueueOrder(drag.order, order)) return;
    drag.order = order;
    setPreview({ ...drag });
  }

  function scroll() {
    const drag = current.current;
    const node = list.current;
    frame.current = 0;
    if (!drag?.moved || !node) return;
    const { top, bottom } = node.getBoundingClientRect();
    const speed = drag.y < top + 18 ? -8 : drag.y > bottom - 18 ? 8 : 0;
    const previous = node.scrollTop;
    node.scrollTop += speed;
    if (node.scrollTop !== previous) {
      update();
      frame.current = requestAnimationFrame(scroll);
    }
  }

  function move(event: PointerEvent<HTMLOListElement>) {
    const drag = current.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.y = event.clientY;
    const firstMove = !drag.moved;
    if (firstMove && Math.abs(drag.startY - drag.y) < 5) return;
    drag.moved = true;
    update(firstMove);
    if (!frame.current) frame.current = requestAnimationFrame(scroll);
  }

  function finish(event: PointerEvent<HTMLOListElement>, commit: boolean) {
    const drag = current.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    current.current = null;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    setPreview(null);
    if (commit && !sameQueueOrder(drag.order, drag.baseline)) reorder(drag.order, drag.baseline);
  }

  return { list, preview, start, move, finish };
}
