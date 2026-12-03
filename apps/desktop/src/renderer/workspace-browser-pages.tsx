import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';
import type { WorkspaceTab } from './workspace-presentation.js';

const BrowserPages = createContext<Set<string> | null>(null);

function closeMissing(pages: Set<string>, keep: Set<string>) {
  for (const viewportId of pages) {
    if (keep.has(viewportId)) continue;
    pages.delete(viewportId);
    void window.horae.sideBrowser({ action: 'CLOSE', viewportId }).catch(() => {});
  }
}

/** The conversation owns the native pages even when its React effects are suspended. */
export function WorkspaceBrowserPages({
  taskId,
  children,
}: {
  taskId: string | null;
  children: ReactNode;
}) {
  const pages = useMemo(() => new Set<string>(), [taskId]);
  useLayoutEffect(() => () => closeMissing(pages, new Set()), [pages]);
  return <BrowserPages.Provider value={pages}>{children}</BrowserPages.Provider>;
}

export function useWorkspaceBrowserPages(tabs: WorkspaceTab[]) {
  const pages = useContext(BrowserPages);
  useLayoutEffect(() => {
    if (!pages) return;
    const active = new Set(
      tabs.flatMap((tab) => (typeof tab === 'object' && 'pageId' in tab ? [tab.pageId] : [])),
    );
    closeMissing(pages, active);
    for (const id of active) pages.add(id);
  }, [pages, tabs]);
}
