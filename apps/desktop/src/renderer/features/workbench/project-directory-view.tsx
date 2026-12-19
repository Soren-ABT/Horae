import { t } from '../../i18n.js';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from 'react';
import type { UserWorkspace } from '../../../../../../packages/contracts/src/user-task.js';
import { WorkbenchFileTree } from './changed-file-tree.js';
import { ProjectDirectory } from './project-directory.js';

const DirectoryContext = createContext<ProjectDirectory | null>(null);
const LayoutContext = createContext<[boolean, (open: boolean) => void] | null>(null);
export const useProjectDirectory = () => useContext(DirectoryContext);
export const useWorkbenchLayout = () => useContext(LayoutContext);

export function WorkbenchProvider({
  workspace,
  authority,
  children,
}: PropsWithChildren<{
  workspace: UserWorkspace | null;
  authority: string;
}>) {
  const directory = useMemo(
    () => (workspace?.state === 'ACTIVE' ? new ProjectDirectory(workspace) : null),
    [authority, workspace?.id, workspace?.revisionHash, workspace?.state],
  );
  const [open, setOpen] = useState(true);
  const layout = useMemo<[boolean, (open: boolean) => void]>(() => [open, setOpen], [open]);
  return (
    <DirectoryContext.Provider value={directory}>
      <LayoutContext.Provider value={layout}>{children}</LayoutContext.Provider>
    </DirectoryContext.Provider>
  );
}

export function ProjectDirectoryTree({
  directory,
  visible,
  selected,
  onSelect,
}: {
  directory: ProjectDirectory;
  visible: boolean;
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const page = useSyncExternalStore(directory.subscribe, directory.snapshot);
  const [filtering, setFiltering] = useState(false);
  useEffect(() => {
    if (visible && !page.pending && !page.error && page.hasMore && (!page.started || filtering))
      void directory.loadMore();
  }, [directory, visible, filtering, page]);
  return (
    <>
      <WorkbenchFileTree
        files={page.files}
        title={t('项目文件')}
        hasMore={page.hasMore}
        pending={page.pending || !page.started}
        onFilter={setFiltering}
        selected={selected}
        onSelect={(file) => onSelect(file.path)}
      />
      {page.error && (
        <p className="bench-note" role="alert">
          {page.error}
        </p>
      )}
      {page.hasMore && page.started && (
        <button
          type="button"
          className="bench-load-more"
          disabled={page.pending}
          onClick={() => void directory.loadMore()}
        >
          {page.pending ? t('正在加载…') : page.error ? t('重新读取目录') : t('加载更多文件')}
        </button>
      )}
    </>
  );
}
