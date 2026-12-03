import { useLayoutEffect, useRef, type KeyboardEventHandler, type RefObject } from 'react';
import type {
  ScheduledFailure,
  ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import { Glyph, icons } from './scheduled-presentation.js';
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
      aria-label={task.title + ' 操作'}
      onKeyDown={onKeyDown}
    >
      {task.canResume && (
        <button role="menuitem" onClick={() => onAction('resume')}>
          <Glyph path={icons.play} size={16} />
          恢复
        </button>
      )}
      {task.state === 'ACTIVE' && (
        <button role="menuitem" onClick={() => onAction('pause')}>
          <Glyph path={icons.pause} size={16} />
          暂停
        </button>
      )}
      {task.canRunNow && (
        <button role="menuitem" onClick={() => onAction('run')}>
          <Glyph path={icons.play} size={16} />
          立即运行
        </button>
      )}
      {task.state !== 'DELETED' && (
        <button role="menuitem" onClick={onEdit}>
          <Glyph path={icons.edit} size={16} />
          编辑
        </button>
      )}
      <button role="menuitem" type="button" onClick={onHistory}>
        <Glyph path={icons.history} size={16} />
        运行历史
      </button>
      {task.state === 'DELETED' ? (
        <button role="menuitem" onClick={() => onAction('restore')}>
          <Glyph path={icons.play} size={16} />
          恢复
        </button>
      ) : (
        <button role="menuitem" className="is-danger" onClick={() => onAction('delete')}>
          <Glyph path={icons.trash} size={16} />
          删除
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
  return (
    <div ref={menu.root} className={'scheduled-task' + (menuOpen ? ' is-open' : '')}>
      <span className="scheduled-task-title" title={task.title}>
        {task.title}
      </span>
      <span className="scheduled-task-when" title={timing}>
        {timing}
      </span>
      {task.lastMissedCount > 0 && (
        <span className="scheduled-task-missed">错过 {task.lastMissedCount} 次</span>
      )}
      {failures.slice(0, 2).map((failure) => (
        <span className="scheduled-task-failure" key={failure.id}>
          <span
            className="scheduled-task-failure-text"
            title={failure.message ?? failure.code ?? '运行失败'}
          >
            {failure.kind === 'BLOCKED' ? '等待处理' : '运行失败'}
            {failure.occurrences > 1 ? ' ×' + failure.occurrences : ''}：
            {failure.code ?? '未知原因'}
          </span>
          <button
            type="button"
            className="scheduled-task-failure-ack"
            onClick={() => void onAck(failure)}
          >
            已读
          </button>
        </span>
      ))}
      <button
        className="scheduled-task-menu"
        ref={menu.trigger}
        aria-haspopup="menu"
        aria-controls={menuOpen ? 'scheduled-actions-' + task.id : undefined}
        onKeyDown={(event) => {
          if (!menuOpen && event.key === 'ArrowDown') {
            event.preventDefault();
            onToggleMenu();
          }
        }}
        aria-label={task.title + ' 菜单'}
        aria-expanded={menuOpen}
        onClick={onToggleMenu}
      >
        ···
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
