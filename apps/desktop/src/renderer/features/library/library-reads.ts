import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import { ReadCoordinator } from '../../read-coordinator.js';
import { readLibraryDirectory } from './library-folders.js';

type DirectoryListener = {
  onChange: () => void;
  onFolders?: (folders: KnowledgeSummary[]) => void;
};

// Both surfaces request the same first page. Share only the in-flight read.
let recent: Promise<KnowledgeLibraryPage> | undefined;
export function readRecentLibraryPage() {
  if (recent) return recent;
  const request = window.horae.queryKnowledgeLibrary({ sort: 'recent', limit: 50 });
  recent = request;
  const release = () => {
    if (recent === request) recent = undefined;
  };
  void request.then(release, release);
  return request;
}

const listeners = new Set<DirectoryListener>();
let directory: Awaited<ReturnType<typeof readLibraryDirectory>> | undefined;
let observer: ReturnType<typeof observeDirectory> | undefined;

function notifyChange() {
  recent = undefined;
  for (const listener of listeners) listener.onChange();
}

function observeDirectory() {
  // Desktop events also include every chat and tool update. Compare the compact
  // collection identities before reloading documents or interrupting pagination.
  const controller = new AbortController();
  let needsRefresh = false;
  const coordinator = new ReadCoordinator(
    () => readLibraryDirectory(controller.signal).catch(() => null),
    (next) => {
      if (!next) {
        needsRefresh = true;
        notifyChange();
        return;
      }
      if (!needsRefresh && next.version === directory?.version) return;
      const hasPrevious = !!directory || needsRefresh;
      needsRefresh = false;
      directory = next;
      for (const listener of listeners) listener.onFolders?.(next.folders);
      if (hasPrevious) notifyChange();
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = window.horae.onChange(() => {
    if (!directory) needsRefresh = true;
    timer ??= setTimeout(() => {
      timer = undefined;
      void coordinator.refresh();
    }, 600);
  });
  void coordinator.refresh();
  return {
    refresh() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void coordinator.refresh();
      }, 0);
    },
    dispose() {
      clearTimeout(timer);
      controller.abort();
      coordinator.dispose();
      off();
    },
  };
}

export function subscribeLibrary(listener: DirectoryListener) {
  listeners.add(listener);
  observer ??= observeDirectory();
  if (directory) listener.onFolders?.(directory.folders);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    observer?.dispose();
    observer = undefined;
    directory = undefined;
    recent = undefined;
  };
}

export function refreshLibraryDirectory() {
  if (!directory) notifyChange();
  observer?.refresh();
}
