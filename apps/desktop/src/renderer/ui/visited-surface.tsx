import { Activity, useEffect, useState, type ReactNode } from 'react';

/** Leave the current list and draft in place while suspending background effects. */
export function VisitedSurface({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  if (!active && !visited) return null;
  return <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity>;
}
