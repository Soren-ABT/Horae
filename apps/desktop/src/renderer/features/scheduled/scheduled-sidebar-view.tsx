import { ScheduledTaskRow } from './scheduled-task-row.js';
import {
  type Group,
  statusLabels,
  icons,
  Glyph,
  scheduleRowTiming,
  systemTimeZone,
} from './scheduled-presentation.js';
import { ScheduleDialog } from './schedule-dialog.js';
import { ScheduledHistory } from './scheduled-history.js';
import type { useScheduledSidebarController } from './scheduled-sidebar-controller.js';
import { usePopupMenu } from '../../ui/popup-menu.js';
export type ScheduledSidebarViewProps = ReturnType<typeof useScheduledSidebarController> & {
  onOpenTask: (taskId: string) => void;
};
export function ScheduledSidebarView({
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
  historyTask,
  setHistoryId,
  closeHistory,
  onOpenTask,
  statusFilter,
  hasStatusFilter,
  showNoMatches,
  setStatusFilter,
  collapsed,
  setCollapsed,
  error,
  load,
  groups,
  failuresFor,
  acknowledge,
}: ScheduledSidebarViewProps) {
  const now = new Date();
  const viewerZone = systemTimeZone();
  return (
    <div className="scheduled-sidebar">
      <ScheduledSidebarScheduledSidebarTitle
        {...{
          searchOpen,
          setSearchOpen,
          filterOpen,
          setFilterOpen,
          setMenuFor,
          statusFilter,
          hasStatusFilter,
          setStatusFilter,
        }}
      />
      {searchOpen && (
        <label className="scheduled-search">
          <Glyph path={icons.search} size={15} />
          <input
            autoFocus
            value={query}
            maxLength={120}
            placeholder="搜索定时任务"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      )}
      <button className="scheduled-sidebar-row is-create" onClick={() => setDialog({})}>
        <Glyph path={icons.plus} size={16} />
        新建任务
      </button>
      {trash && <p className="scheduled-sidebar-note">回收站</p>}
      <div className="scheduled-task-list">
        {groups.map((entry) => (
          <section
            className="scheduled-group"
            key={entry.group}
            aria-labelledby={'schedule-heading-' + entry.group}
          >
            <button
              id={'schedule-heading-' + entry.group}
              className="scheduled-group-label"
              aria-expanded={!collapsed[entry.group]}
              onClick={() =>
                setCollapsed((old) => ({
                  ...old,
                  [entry.group]: !old[entry.group],
                }))
              }
            >
              {entry.label}
              <span
                className="scheduled-group-chevron"
                data-open={!collapsed[entry.group]}
                aria-hidden="true"
              >
                <Glyph path={icons.chevron} size={13} />
              </span>
            </button>
            {!collapsed[entry.group] &&
              entry.items.map((task) => (
                <ScheduledTaskRow
                  key={task.id}
                  task={task}
                  timing={scheduleRowTiming(task, now, viewerZone)}
                  failures={failuresFor.get(task.id) ?? []}
                  menuOpen={menuFor === task.id}
                  onToggleMenu={() =>
                    setMenuFor((current) => (current === task.id ? null : task.id))
                  }
                  onDismissMenu={() =>
                    setMenuFor((current) => (current === task.id ? null : current))
                  }
                  onAck={acknowledge}
                  onAction={(action) => void controlTask(task, action)}
                  onEdit={() => setDialog({ task })}
                  onHistory={() => {
                    setMenuFor(null);
                    setHistoryId(task.id);
                  }}
                />
              ))}
          </section>
        ))}
        {showNoMatches && (
          <p className="scheduled-sidebar-empty" role="status">
            没有匹配的定时任务
          </p>
        )}
        {error && <p className="scheduled-sidebar-error">{error}</p>}
      </div>
      <button
        className="scheduled-sidebar-row is-trash"
        onClick={() => setTrash((value) => !value)}
      >
        <Glyph path={icons.trash} size={16} />
        {trash ? '返回任务' : '回收站'}
      </button>
      {dialog && (
        <ScheduleDialog
          {...(dialog.task ? { task: dialog.task } : {})}
          onClose={() => setDialog(null)}
          onSaved={() => void load()}
        />
      )}
      {historyTask && (
        <ScheduledHistory
          key={historyTask.id}
          task={historyTask}
          onClose={closeHistory}
          onOpenTask={onOpenTask}
        />
      )}
    </div>
  );
}

type ScheduledSidebarScheduledSidebarTitleProps = Pick<
  ScheduledSidebarViewProps,
  | 'searchOpen'
  | 'setSearchOpen'
  | 'filterOpen'
  | 'setFilterOpen'
  | 'setMenuFor'
  | 'statusFilter'
  | 'hasStatusFilter'
  | 'setStatusFilter'
>;
function ScheduledSidebarScheduledSidebarTitle({
  searchOpen,
  setSearchOpen,
  filterOpen,
  setFilterOpen,
  setMenuFor,
  statusFilter,
  hasStatusFilter,
  setStatusFilter,
}: ScheduledSidebarScheduledSidebarTitleProps) {
  const menu = usePopupMenu(filterOpen, () => setFilterOpen(false));
  const showFilter = () => {
    setSearchOpen(false);
    setMenuFor(null);
    setFilterOpen(true);
  };
  return (
    <>
      <div className="scheduled-sidebar-title">
        <h1>定时任务</h1>
        <div className="scheduled-sidebar-actions">
          <div className="scheduled-popover-anchor" ref={menu.root}>
            <button
              ref={menu.trigger}
              aria-haspopup="menu"
              onKeyDown={(event) => {
                if (!filterOpen && event.key === 'ArrowDown') {
                  event.preventDefault();
                  showFilter();
                }
              }}
              className={'icon-button' + (filterOpen || hasStatusFilter ? ' is-active' : '')}
              aria-label="筛选定时任务"
              aria-expanded={filterOpen}
              title="筛选"
              onClick={() => (filterOpen ? setFilterOpen(false) : showFilter())}
            >
              <Glyph path={icons.filter} size={19} />
            </button>
            {filterOpen && (
              <div
                className="scheduled-popover"
                role="menu"
                aria-label="筛选定时任务"
                onKeyDown={menu.onMenuKeyDown}
              >
                <p className="scheduled-popover-label">状态</p>
                {(['running', 'paused', 'done'] as Group[]).map((status) => (
                  <button
                    key={status}
                    role="menuitemcheckbox"
                    aria-checked={statusFilter[status]}
                    onClick={() =>
                      setStatusFilter((old) => ({
                        ...old,
                        [status]: !old[status],
                      }))
                    }
                  >
                    {statusLabels[status]}
                    {statusFilter[status] && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            className={'icon-button' + (searchOpen ? ' is-active' : '')}
            aria-label="搜索定时任务"
            aria-expanded={searchOpen}
            title="搜索"
            onClick={() => {
              setSearchOpen((value) => !value);
              setFilterOpen(false);
              setMenuFor(null);
            }}
          >
            <Glyph path={icons.search} size={19} />
          </button>
        </div>
      </div>
    </>
  );
}
