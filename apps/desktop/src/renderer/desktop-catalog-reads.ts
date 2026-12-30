import { useEffect } from 'react';
import type { AppController } from './app.js';
import { notify } from './features/settings/notify.js';
import { notifyScheduledRun } from './notify-scheduled.js';
import { ReadCoordinator, type ReadHandle } from './read-coordinator.js';
type Ports = Pick<
  AppController,
  | 'readSelection'
  | 'eventCursor'
  | 'desktopRead'
  | 'shutdown'
  | 'setSnapshot'
  | 'setSelectedConversation'
  | 'setSelected'
  | 'setNavigation'
  | 'setTaskStatuses'
  | 'setNextCursor'
  | 'setPageCursor'
  | 'projectEpoch'
  | 'setConnections'
  | 'resourceInitialization'
  | 'setResources'
  | 'readers'
  | 'refresh'
  | 'setError'
  | 'selected'
  | 'showArchived'
  | 'pageCursor'
>;
export function useDesktopCatalogReads({
  readSelection,
  eventCursor,
  desktopRead,
  shutdown,
  setSnapshot,
  setSelectedConversation,
  setSelected,
  setNavigation,
  setTaskStatuses,
  setNextCursor,
  setPageCursor,
  projectEpoch,
  setConnections,
  resourceInitialization,
  setResources,
  readers,
  refresh,
  setError,
  selected,
  showArchived,
  pageCursor,
}: Ports): void {
  useEffect(() => {
    const resourceReaders: ReadHandle[] = [
      new ReadCoordinator(
        async () => {
          const input = {
            ...readSelection.current,
            ...(eventCursor.current === undefined ? {} : { afterEvent: eventCursor.current }),
          };
          const epoch = projectEpoch.current;
          return { ...(await desktopRead.read(input)), epoch };
        },
        ({ input, page, reset, epoch }) => {
          if (shutdown.current) return;
          eventCursor.current = page.eventCursor;
          for (const notice of page.scheduledNotices ?? []) notifyScheduledRun(notice);
          if (page.hasMoreEvents) void resourceReaders[0]!.refresh().catch(() => {});
          if (document.hidden)
            for (const item of page.completions) notify('task-complete', '任务已完成', item.title);
          if (input.taskId === readSelection.current.taskId) {
            setSnapshot({ ...page.bootstrap, tasks: page.view ? [page.view] : [] });
            setSelectedConversation(page.selectedConversation);
            if (input.taskId && !page.view) setSelected(null);
          }
          const current = readSelection.current;
          if (
            input.archived === current.archived &&
            input.cursor?.offset === current.cursor?.offset &&
            input.cursor?.catalogHash === current.cursor?.catalogHash
          ) {
            // A desktop read that began before a project save can still
            // publish its conversations. Keep the newer project directory.
            if (epoch === projectEpoch.current) setNavigation(page.navigation);
            else setNavigation((current) => ({ ...page.navigation, projects: current.projects }));
            setTaskStatuses(page.taskStatuses);
            setNextCursor(page.nextCursor);
            if (reset) setPageCursor(null);
          }
        },
      ),
      new ReadCoordinator(() => window.horae.listConnections(), setConnections),
      new ReadCoordinator(
        async () => {
          await (resourceInitialization.current ??= window.horae
            .initializeModelResources()
            .catch((error) => {
              resourceInitialization.current = null;
              throw error;
            }));
          return window.horae.listModelResources();
        },
        (catalog) =>
          setResources((current) =>
            !current || catalog.revision >= current.revision ? catalog : current,
          ),
      ),
    ];
    readers.current = resourceReaders;
    const update = () =>
      void refresh().catch((e) => {
        if (!shutdown.current) setError(e instanceof Error ? e.message : '连接失败');
      });
    const unsubscribe = window.horae?.onChange(update);
    const timer = setInterval(update, 5000);
    return () => {
      for (const reader of resourceReaders) reader.dispose();
      if (readers.current === resourceReaders) readers.current = [];
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [desktopRead, refresh, projectEpoch]);
  // This effect owns the initial refresh as well as navigation changes.
  useEffect(() => {
    void refresh().catch((failure) => {
      if (!shutdown.current) setError(failure instanceof Error ? failure.message : '读取失败');
    });
  }, [desktopRead, selected, showArchived, pageCursor, refresh]);
}
