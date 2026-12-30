import { t } from '../../i18n.js';
import { useLayoutEffect, useRef, type KeyboardEventHandler, type RefObject } from 'react';
import {
  needsScheduledInput,
  type ScheduledFailure,
  type ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import { Glyph, icons, scheduledIssueLabel } from './scheduled-presentation.js';
import { Icon } from '../../icons.js';
import { usePopupMenu } from '../../ui/popup-menu.js';

export type ScheduledRowAction = 'resume' | 'pause' | 'run' | 'restore' | 'delete';
interface MenuProps {
  task: ScheduledTaskView;
  onAction: (action: ScheduledRowAction) => void;
  onEdit: () => void;
  onHistory: () => void;
}

function ScheduledTaskMenu({
  task,
  onAction,
  onEdit,
  onHistory,
  trigger,
  onKeyDown,
}: MenuProps & {
  trigger: RefObject<HTMLButtonElement | null>;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (trigger.current) panel.current?.showPopover({ source: trigger.current });
  }, [trigger]);
  return (
    <div
      id={'scheduled-actions-' + task.id}
      ref={panel}
      popover="manual"
      className="scheduled-menu"
      role="menu"
      aria-label={t('{title} 操作', { title: task.title })}
      onKeyDown={onKeyDown}
    >
      {task.canResume && (
        <button role="menuitem" tabIndex={-1} onClick={() => onAction('resume')}>
          <Glyph path={icons.play} size={16} />
          {t('恢复')}
        </button>
      )}
      {task.state === 'ACTIVE' && (
        <button role="menuitem" tabIndex={-1} onClick={() => onAction('pause')}>
          <Glyph path={icons.pause} size={16} />
          {t('暂停')}
        </button>
      )}
      {task.canRunNow && (
        <button role="menuitem" tabIndex={-1} onClick={() => onAction('run')}>
          <Glyph path={icons.play} size={16} />
          {t('立即运行')}
        </button>
      )}
      {task.state !== 'DELETED' && (
        <button role="menuitem" tabIndex={-1} aria-haspopup="dialog" onClick={onEdit}>
          <Glyph path={icons.edit} size={16} />
          {t('编辑')}
        </button>
      )}
      <button
        role="menuitem"
        tabIndex={-1}
        type="button"
        aria-haspopup="dialog"
        onClick={onHistory}
      >
        <Glyph path={icons.history} size={16} />
        {t('运行历史')}
      </button>
      {task.state === 'DELETED' ? (
        <button role="menuitem" tabIndex={-1} onClick={() => onAction('restore')}>
          <Glyph path={icons.play} size={16} />
          {t('恢复')}
        </button>
      ) : (
        <button
          role="menuitem"
          tabIndex={-1}
          className="is-danger"
          onClick={() => onAction('delete')}
        >
          <Glyph path={icons.trash} size={16} />
          {t('删除')}
        </button>
      )}
    </div>
  );
}

export function ScheduledTaskRow({
  task,
  timing,
  failures,
  menuOpen,
  onToggleMenu,
  onDismissMenu,
  onAck,
  onAction,
  onEdit,
  onHistory,
}: MenuProps & {
  timing: string;
  failures: ScheduledFailure[];
  menuOpen: boolean;
  onToggleMenu: () => void;
  onDismissMenu: () => void;
  onAck: (failure: ScheduledFailure) => Promise<void>;
}) {
  const menu = usePopupMenu(menuOpen, onDismissMenu);
  const choose = (action: () => void) => {
    menu.dismiss();
    action();
  };
  const waitingForInput = needsScheduledInput(task.pauseReason);
  const completedButBlocked = task.state === 'COMPLETED' && task.lastStatus === 'BLOCKED';
  const needsInput = waitingForInput || completedButBlocked;
  const inputIssue = needsInput
    ? failures.find((failure) => needsScheduledInput(failure.code))
    : undefined;
  const showInput = task.state !== 'DELETED' && (waitingForInput || inputIssue !== undefined);
  const inputCode =
    task.pauseReason === 'WEB_SEARCH_NOT_CONFIGURED'
      ? task.pauseReason
      : (inputIssue?.code ?? 'NEEDS_INPUT');
  const otherFailures = failures.filter(
    (failure) =>
      !needsScheduledInput(failure.code) &&
      (failure.code !== 'WAITING_APPROVAL' ||
        task.pauseReason === 'WAITING_APPROVAL' ||
        completedButBlocked),
  );
  return (
    <div ref={menu.root} className={'scheduled-task' + (menuOpen ? ' is-open' : '')}>
      <button
        type="button"
        className="scheduled-task-open"
        onClick={onHistory}
        aria-label={t('{title} 运行历史', { title: task.title })}
        aria-haspopup="dialog"
        title={t('查看任务和运行历史')}
      >
        <span className="scheduled-task-title" title={task.title}>
          {task.title}
        </span>
        <span className="scheduled-task-when" title={timing}>
          {timing}
        </span>
      </button>
      {task.lastMissedCount > 0 && (
        <span className="scheduled-task-missed">
          {t('错过 {count} 次', { count: task.lastMissedCount })}
        </span>
      )}
      {showInput && (
        <span className="scheduled-task-failure is-actionable">
          <span className="scheduled-task-failure-text">
            {scheduledIssueLabel(inputCode, true)}
          </span>
          <button type="button" className="scheduled-task-failure-ack" onClick={onEdit}>
            {inputCode === 'WEB_SEARCH_NOT_CONFIGURED' ? t('去配置') : t('补充说明')}
          </button>
          {inputCode !== 'WEB_SEARCH_NOT_CONFIGURED' && (
            <button type="button" className="scheduled-task-failure-ack" onClick={onHistory}>
              {t('查看运行')}
            </button>
          )}
        </span>
      )}
      {otherFailures.slice(0, 2).map((failure) => (
        <span className="scheduled-task-failure" key={failure.id}>
          <span className="scheduled-task-failure-text">
            {scheduledIssueLabel(failure.code, failure.kind === 'BLOCKED')}
            {failure.occurrences > 1 ? ' ×' + failure.occurrences : ''}
          </span>
          <button
            type="button"
            className="scheduled-task-failure-ack"
            onClick={() => void onAck(failure)}
          >
            {t('已读')}
          </button>
        </span>
      ))}
      <button
        className="scheduled-task-menu"
        ref={menu.trigger}
        aria-haspopup="menu"
        aria-controls={menuOpen ? 'scheduled-actions-' + task.id : undefined}
        onKeyDown={(event) => menu.onTriggerKeyDown(event, onToggleMenu)}
        aria-label={t('{title} 菜单', { title: task.title })}
        aria-expanded={menuOpen}
        onClick={onToggleMenu}
      >
        <Icon name="more" size={16} />
      </button>
      {menuOpen && (
        <ScheduledTaskMenu
          task={task}
          trigger={menu.trigger}
          onKeyDown={menu.onMenuKeyDown}
          onAction={(action) => choose(() => onAction(action))}
          onEdit={() => choose(onEdit)}
          onHistory={() => choose(onHistory)}
        />
      )}
    </div>
  );
}
