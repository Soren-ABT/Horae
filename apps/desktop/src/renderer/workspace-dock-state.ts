import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskPanel } from './task-overview.js';
import { useRecentWorkspaceFiles } from './workspace-recent-files.js';
import { useWorkspaceBrowserPages } from './workspace-browser-pages.js';
import {
  workspaceTabId,
  type WorkspaceFileTab,
  type WorkspacePageTab,
  type WorkspaceTab,
} from './workspace-presentation.js';
export function useWorkspaceDockState({
  clearMessageRead,
  clearPublicArtifact,
  identity,
  fileScope,
}: {
  clearMessageRead: () => void;
  clearPublicArtifact: () => void;
  identity: string;
  fileScope: string;
}) {
  const { recentFiles, rememberFile } = useRecentWorkspaceFiles(fileScope);
  const [dock, setDock] = useState<{
    tabs: WorkspaceTab[];
    selected: WorkspaceTab | null;
    visible: boolean;
    publicOrigin: string | null;
  }>({ tabs: [], selected: null, visible: false, publicOrigin: null });
  useWorkspaceBrowserPages(dock.tabs);
  const summaryPinKey = 'horae.summary-panel-pinned.v1';
  const [summaryVisible, setSummaryVisibleState] = useState(() => {
    try {
      return localStorage.getItem(summaryPinKey) === 'true';
    } catch {
      return false;
    }
  });
  const setSummaryVisible = (next: boolean | ((value: boolean) => boolean)) => {
    setSummaryVisibleState((current) => {
      const value = typeof next === 'function' ? next(current) : next;
      try {
        localStorage.setItem(summaryPinKey, String(value));
      } catch {
        /* Pinning is a local preference; task state is unaffected. */
      }
      return value;
    });
  };
  const workspaceReadGeneration = useRef(0);
  const workspaceAlive = useRef(true);
  const currentArtifactScope = useRef(identity);
  currentArtifactScope.current = identity;
  const artifactScopeKey = identity;
  useEffect(() => {
    workspaceAlive.current = true;
    return () => {
      workspaceAlive.current = false;
      workspaceReadGeneration.current++;
    };
  }, []);
  const showWorkspaceTab = (next: WorkspaceTab, fromRead = false) => {
    if (!fromRead) workspaceReadGeneration.current++;
    const tab = next === 'launcher' ? { pageId: crypto.randomUUID(), url: '', title: '' } : next;
    const id = workspaceTabId(tab);
    if (typeof tab === 'object' && 'path' in tab) rememberFile(tab);
    setDock((current) => {
      const existing = current.tabs.find((tab) => workspaceTabId(tab) === id);
      if (existing === current.selected && current.visible) return current;
      return {
        tabs: existing ? current.tabs : [...current.tabs, tab],
        selected: existing ?? tab,
        visible: true,
        publicOrigin:
          fromRead && tab === 'public' && current.selected && current.selected !== 'public'
            ? workspaceTabId(current.selected)
            : current.publicOrigin,
      };
    });
  };
  useEffect(() => {
    const open = (event: Event) => {
      const url = (event as CustomEvent<string>).detail;
      const pageId = crypto.randomUUID();
      event.preventDefault();
      void window.horae.sideBrowser({ action: 'NAVIGATE', viewportId: pageId, url }).then(() => {
        showWorkspaceTab({ pageId, url, title: '' });
      });
    };
    window.addEventListener('horae-open-browser', open);
    return () => window.removeEventListener('horae-open-browser', open);
  }, []);
  const hideWorkspace = () => {
    workspaceReadGeneration.current++;
    setDock((current) => ({ ...current, visible: false }));
  };
  const openWorkbenchFile = (file: WorkspaceFileTab) => showWorkspaceTab(file);
  const updateWorkspacePage = useCallback((page: WorkspacePageTab) => {
    setDock((current) => {
      const prior = current.tabs.find(
        (tab): tab is WorkspacePageTab =>
          typeof tab === 'object' && 'pageId' in tab && tab.pageId === page.pageId,
      );
      if (!prior || (prior.url === page.url && prior.title === page.title)) return current;
      return {
        ...current,
        tabs: current.tabs.map((tab) => (tab === prior ? page : tab)),
        selected: current.selected === prior ? page : current.selected,
      };
    });
  }, []);
  const openPanel = (next: TaskPanel) => {
    clearMessageRead();
    showWorkspaceTab(next);
  };
  const closeWorkspaceTab = (id: string) => {
    workspaceReadGeneration.current++;
    setDock((current) => {
      const index = current.tabs.findIndex((tab) => workspaceTabId(tab) === id);
      if (index < 0) return current;
      const tabs = current.tabs.filter((_, position) => position !== index);
      const origin =
        id === 'public' ? tabs.find((tab) => workspaceTabId(tab) === current.publicOrigin) : null;
      const selected =
        current.selected === current.tabs[index]
          ? (origin ?? tabs[index] ?? tabs[index - 1] ?? null)
          : current.selected;
      return {
        tabs,
        selected,
        visible: current.visible && selected !== null,
        publicOrigin: id === 'public' || id === current.publicOrigin ? null : current.publicOrigin,
      };
    });
    if (id === 'public') clearPublicArtifact();
  };
  return {
    recentFiles,
    panel: dock.visible ? dock.selected : null,
    openedTabs: dock.tabs,
    summaryVisible,
    setSummaryVisibleState,
    setSummaryVisible,
    lastWorkspaceTab: dock.selected,
    workspaceReadGeneration,
    workspaceAlive,
    currentArtifactScope,
    artifactScopeKey,
    showWorkspaceTab,
    hideWorkspace,
    openWorkbenchFile,
    updateWorkspacePage,
    openPanel,
    closeWorkspaceTab,
  };
}
