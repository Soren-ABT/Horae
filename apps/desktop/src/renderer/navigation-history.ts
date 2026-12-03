import { useLayoutEffect, useRef, useState } from 'react';

/** View navigation never dispatches a task or replays a model request. */
export function useNavigationHistory<T>(location: T, apply: (value: T) => void) {
  const key = JSON.stringify(location);
  const current = useRef({ entries: [location], index: 0, key, restoring: '' });
  const [, redraw] = useState(0);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useLayoutEffect(() => {
    const trail = current.current;
    if (key === trail.key) return;
    trail.key = key;
    if (trail.restoring === key) trail.restoring = '';
    else {
      trail.restoring = '';
      trail.entries = [...trail.entries.slice(0, trail.index + 1), location].slice(-100);
      trail.index = trail.entries.length - 1;
    }
    redraw((value) => value + 1);
  }, [key]);
  const go = (direction: -1 | 1) => {
    const trail = current.current;
    const index = trail.index + direction;
    if (index < 0 || index >= trail.entries.length || trail.restoring) return;
    trail.index = index;
    const target = trail.entries[index]!;
    trail.restoring = JSON.stringify(target);
    applyRef.current(target);
    redraw((value) => value + 1);
  };
  return {
    canBack: current.current.index > 0,
    canForward: current.current.index < current.current.entries.length - 1,
    back: () => go(-1),
    forward: () => go(1),
  };
}
