import { useId, useRef } from 'react';
import { t } from '../../i18n.js';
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
import { menuOwnsKey } from '../../ui/menu-navigation.js';
import { usePopupMenu } from '../../ui/popup-menu.js';
export type ScheduledSidebarViewProps = ReturnType<typeof useScheduledSidebarController> & {
  onOpenTask: (taskId: string) => void;
};
export function ScheduledSidebarView(props: ScheduledSidebarViewProps) {
  const {
    controlTask,
    editTask,
    trash,
    setTrash,
    menuFor,
    setMenuFor,
    dialog,
    setDialog,
    historyTask,
    setHistoryId,
    closeHistory,
    onOpenTask,
    empty,
    showNoMatches,
    collapsed,
    setCollapsed,
    error,
    load,
    groups,
    failuresFor,
    acknowledge,
  } = props;
  const now = new Date();
  const viewerZone = systemTimeZone();
  return (
    <div className="scheduled-sidebar">
      <ScheduledSidebarTitle {...props} />
      <button
        className="scheduled-sidebar-row is-create"
        aria-haspopup="dialog"
        onClick={() => setDialog({})}
      >
        <Glyph path={icons.plus} size={16} />
        {t('新建任务')}
      </button>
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
              {t(entry.label)}
              <span className="scheduled-group-count" aria-hidden="true">
                {entry.items.length}
              </span>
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
                  onEdit={() => void editTask(task.id)}
                  onHistory={() => {
                    setMenuFor(null);
                    setHistoryId(task.id);
                  }}
                />
              ))}
          </section>
        ))}
        {showNoMatches || empty ? (
          <p className="scheduled-sidebar-empty" role="status">
            {showNoMatches
              ? t('没有匹配的定时任务')
              : trash
                ? t('回收站为空')
                : t('还没有安排任务')}
          </p>
        ) : null}
        {error && (
          <p className="scheduled-sidebar-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <button
        className="scheduled-sidebar-row is-trash"
        onClick={() => setTrash((value) => !value)}
      >
        <Glyph path={icons.trash} size={16} />
        {trash ? t('返回任务') : t('回收站')}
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

type ScheduledSidebarTitleProps = Pick<
  ScheduledSidebarViewProps,
  | 'query'
  | 'setQuery'
  | 'searchOpen'
  | 'setSearchOpen'
  | 'filterOpen'
  | 'setFilterOpen'
  | 'setMenuFor'
  | 'statusFilter'
  | 'hasStatusFilter'
  | 'setStatusFilter'
>;
function ScheduledSidebarTitle({
  query,
  setQuery,
  searchOpen,
  setSearchOpen,
  filterOpen,
  setFilterOpen,
  setMenuFor,
  statusFilter,
  hasStatusFilter,
  setStatusFilter,
}: ScheduledSidebarTitleProps) {
  const filterId = useId();
  const searchId = useId();
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const menu = usePopupMenu(filterOpen, () => setFilterOpen(false));
  const showFilter = () => {
    setSearchOpen(false);
    setMenuFor(null);
    setFilterOpen(true);
  };
  return (
    <>
      <div className="scheduled-sidebar-title">
        <h1>{t('定时任务')}</h1>
        <div className="scheduled-sidebar-actions">
          <div className="scheduled-popover-anchor" ref={menu.root}>
            <button
              ref={menu.trigger}
              aria-haspopup="menu"
              aria-controls={filterOpen ? filterId : undefined}
              onKeyDown={(event) => menu.onTriggerKeyDown(event, showFilter)}
              className={'icon-button' + (filterOpen || hasStatusFilter ? ' is-active' : '')}
              aria-label={t('筛选定时任务')}
              aria-expanded={filterOpen}
              title={t('筛选')}
              onClick={() => (filterOpen ? setFilterOpen(false) : showFilter())}
            >
              <Glyph path={icons.filter} size={19} />
            </button>
            {filterOpen && (
              <div
                id={filterId}
                className="scheduled-popover"
                role="menu"
                aria-label={t('筛选定时任务')}
                onKeyDown={menu.onMenuKeyDown}
              >
                <p className="scheduled-popover-label">{t('状态')}</p>
                {(['running', 'paused', 'done'] as Group[]).map((status) => (
                  <button
                    key={status}
                    tabIndex={-1}
                    role="menuitemcheckbox"
                    aria-checked={statusFilter[status]}
                    onClick={() =>
                      setStatusFilter((old) => ({
                        ...old,
                        [status]: !old[status],
                      }))
                    }
                  >
                    {t(statusLabels[status])}
                    {statusFilter[status] && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            ref={searchTrigger}
            className={'icon-button' + (searchOpen ? ' is-active' : '')}
            aria-label={t('搜索定时任务')}
            aria-controls={searchOpen ? searchId : undefined}
            aria-expanded={searchOpen}
            title={t('搜索')}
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
      {searchOpen && (
        <label className="scheduled-search">
          <Glyph path={icons.search} size={15} />
          <input
            id={searchId}
            autoFocus
            type="search"
            aria-label={t('搜索定时任务')}
            value={query}
            maxLength={120}
            placeholder={t('搜索定时任务')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !menuOwnsKey(event)) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.repeat) return;
              if (query) setQuery('');
              else {
                setSearchOpen(false);
                searchTrigger.current?.focus({ preventScroll: true });
              }
            }}
          />
        </label>
      )}
    </>
  );
}
