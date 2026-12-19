import type { ScheduledRowAction } from './scheduled-task-row.js';
import { useScheduledLedger } from './scheduled-ledger.js';
import { useCallback, useMemo, useState } from 'react';
import type {
  ScheduledFailure,
  ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import { type Group, statusLabels, messageOf } from './scheduled-presentation.js';
export type ScheduledSidebarProps = Record<string, never>;
export function useScheduledSidebarController() {
  const [trash, setTrash] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ task?: ScheduledTaskView } | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const closeHistory = useCallback(() => setHistoryId(null), []);
  const [statusFilter, setStatusFilter] = useState<Record<Group, boolean>>({
    running: true,
    paused: true,
    done: true,
  });
  const [collapsed, setCollapsed] = useState<Record<Group, boolean>>({
    running: false,
    paused: false,
    done: true,
  });
  const { tasks, failures, error, setError, load, isCurrent } = useScheduledLedger(trash);
  const searchText = searchOpen ? query.trim().toLocaleLowerCase() : '';
  const hasStatusFilter = Object.values(statusFilter).includes(false);
  const visible = useMemo(
    () =>
      (tasks ?? []).filter(
        (task) =>
          statusFilter[task.group] &&
          (!searchText || task.title.toLocaleLowerCase().includes(searchText)),
      ),
    [tasks, searchText, statusFilter],
  );
  const groups = useMemo(() => {
    if (trash)
      return visible.length ? [{ group: 'running' as Group, label: '回收站', items: visible }] : [];
    return (['running', 'paused', 'done'] as Group[])
      .map((group) => ({
        group,
        label: statusLabels[group],
        items: visible.filter((task) => task.group === group),
      }))
      .filter((entry) => entry.items.length > 0);
  }, [visible, trash]);
  const failuresFor = useMemo(() => {
    const map = new Map<string, ScheduledFailure[]>();
    for (const failure of failures) {
      const list = map.get(failure.scheduleId) ?? [];
      list.push(failure);
      map.set(failure.scheduleId, list);
    }
    return map;
  }, [failures]);
  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      if (!isCurrent()) return;
      setMenuFor(null);
      await load();
    } catch (failure) {
      if (isCurrent()) setError(messageOf(failure));
    }
  };
  const acknowledge = async (failure: ScheduledFailure) => {
    try {
      await window.horae.scheduledFailureAck({ id: failure.id });
      if (isCurrent()) await load();
    } catch (problem) {
      if (isCurrent()) setError(messageOf(problem));
    }
  };
  const controlTask = (task: ScheduledTaskView, action: ScheduledRowAction) =>
    act(() => {
      const versioned = { id: task.id, expectedRevision: task.revision };
      switch (action) {
        case 'resume':
          return window.horae.scheduledTaskResume(versioned);
        case 'pause':
          return window.horae.scheduledTaskPause(versioned);
        case 'run':
          return window.horae.scheduledTaskRun({ id: task.id, requestId: crypto.randomUUID() });
        case 'restore':
          return window.horae.scheduledTaskRestore(versioned);
        case 'delete':
          return window.horae.scheduledTaskDelete(versioned);
      }
    });
  return {
    controlTask,
    trash,
    setTrash,
    query,
    setQuery,
    searchOpen,
    setSearchOpen,
    filterOpen,
    setFilterOpen,
    menuFor,
    setMenuFor,
    dialog,
    setDialog,
    historyTask: tasks?.find((task) => task.id === historyId),
    setHistoryId,
    closeHistory,
    statusFilter,
    hasStatusFilter,
    empty: tasks?.length === 0 && !error,
    showNoMatches: tasks !== null && !error && !visible.length && (hasStatusFilter || !!searchText),
    setStatusFilter,
    collapsed,
    setCollapsed,
    error,
    load,
    groups,
    failuresFor,
    act,
    acknowledge,
  };
}
