// Advance by elapsed time rather than transport chunk count. A new line
// retargets the same motion. The last fractional pixel is always settled.
export function nextPosition(top: number, end: number, milliseconds: number) {
  const gap = end - top;
  if (gap <= 1 || milliseconds >= 120) return end;
  return Math.min(end, top + Math.max(1, gap * (1 - Math.exp(-milliseconds / 33))));
}

export function readingSelection(view: HTMLElement, selected = view.ownerDocument.getSelection()) {
  return (
    !!selected &&
    !selected.isCollapsed &&
    !!selected.anchorNode &&
    view.contains(selected.anchorNode) &&
    !!selected.focusNode &&
    view.contains(selected.focusNode)
  );
}

export function createTranscriptMotion(
  view: HTMLElement,
  moved: (position: number) => void,
  detach: () => void,
  selecting: () => boolean = () => readingSelection(view),
) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const instant = () =>
    reduced.matches || view.ownerDocument.documentElement.dataset.motion === 'reduced';
  let frame = 0;
  let last = 0;
  let aim = 0;
  let expected = 0;
  const stop = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  };
  const tick = (time: number) => {
    frame = 0;
    const top = view.scrollTop;
    const end = Math.min(aim, view.scrollHeight - view.clientHeight);
    if (end <= top) return;
    // A wheel, trackpad, selection, or keyboard action always wins.
    if (top < expected - 0.25 || selecting()) {
      detach();
      return;
    }
    view.scrollTop = instant() ? end : nextPosition(top, end, Math.max(1, time - last));
    expected = view.scrollTop;
    last = time;
    moved(expected);
    if (end > expected && expected > top) frame = requestAnimationFrame(tick);
  };
  return {
    stop,
    follow(end: number, animate: boolean) {
      const gap = end - view.scrollTop;
      if (!animate || gap <= 2 || gap > Math.min(view.clientHeight * 0.42, 200) || instant()) {
        stop();
        if (gap !== 0) view.scrollTop = end;
        moved(view.scrollTop);
        return;
      }
      aim = end;
      if (!frame) {
        expected = view.scrollTop;
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    },
  };
}
