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
  | 'setProjectId'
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
  setProjectId,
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
          return desktopRead.read(input);
        },
        ({ input, page, reset }) => {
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
            setNavigation(page.navigation);
            setTaskStatuses(page.taskStatuses);
            setNextCursor(page.nextCursor);
            if (reset) setPageCursor(null);
            setProjectId((old) =>
              old && page.navigation.projects.some((item) => item.id === old) ? old : null,
            );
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
    update();
    const unsubscribe = window.horae?.onChange(update);
    const timer = setInterval(update, 5000);
    return () => {
      for (const reader of resourceReaders) reader.dispose();
      if (readers.current === resourceReaders) readers.current = [];
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [desktopRead, refresh]);
  useEffect(() => {
    void refresh().catch((failure) => {
      if (!shutdown.current) setError(failure instanceof Error ? failure.message : '读取失败');
    });
  }, [selected, showArchived, pageCursor, refresh]);
}
