import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { readingSelection } from './transcript-motion.js';

// Follow only new material. A manual scroll or selection suspends follow,
// including while the model replaces a partial summary with its final text.
export function useSummaryScroll(
  ref: RefObject<HTMLDivElement | null>,
  active: boolean,
  live: boolean,
  initialTail: boolean,
) {
  const [long, setLong] = useState(false);
  const [below, setBelow] = useState(false);
  const following = useRef(initialTail);
  const progress = useRef<HTMLDivElement>(null);
  const resume = () => {
    const node = ref.current;
    if (!node) return;
    following.current = true;
    node.scrollTop = node.scrollHeight;
  };
  useLayoutEffect(() => {
    const view = ref.current,
      prose = view?.firstElementChild;
    if (!active || !view || !prose) return;
    let last = view.scrollTop;
    function edges(node: HTMLElement) {
      const length = node.scrollHeight - node.clientHeight;
      const distance = length - node.scrollTop;
      if (progress.current) {
        const fraction = length > 2 ? Math.max(0, Math.min(1, node.scrollTop / length)) : 0;
        progress.current.style.transform = 'scaleX(' + fraction + ')';
      }
      node.toggleAttribute('data-above', node.scrollTop > 2);
      node.toggleAttribute('data-below', distance > 2);
      setLong(length > 2);
      setBelow(distance > 2);
      last = node.scrollTop;
      return distance;
    }
    const measure = () => {
      if (!view.clientHeight) return;
      if (readingSelection(view)) following.current = false;
      if (following.current && live) view.scrollTop = view.scrollHeight;
      edges(view);
    };
    const scroll = () => {
      if (view.scrollTop < last - 1) following.current = false;
      if (edges(view) <= 2) following.current = true;
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY < 0) following.current = false;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    observer.observe(prose);
    measure();
    view.addEventListener('scroll', scroll, { passive: true });
    view.addEventListener('wheel', wheel, { passive: true });
    return () => {
      view.removeEventListener('scroll', scroll);
      view.removeEventListener('wheel', wheel);
      observer.disconnect();
      view.removeAttribute('data-above');
      view.removeAttribute('data-below');
    };
  }, [ref, active, live]);
  return { long, below, resume, following, progress };
}
