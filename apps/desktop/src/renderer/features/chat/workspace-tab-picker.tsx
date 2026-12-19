import { t } from '../../i18n.js';
import { useEffect, useId, useState } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { usePopupMenu } from '../../ui/popup-menu.js';

type Tab = { id: string; title: string; tooltip?: string; icon?: IconName };

/** Both ends of the workbench use the same list, including tabs scrolled out of view. */
export function WorkspaceTabPicker({
  label,
  tabs,
  activeId,
  onSelect,
  onToggle,
  expanded = false,
}: {
  label: string;
  tabs: Tab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onToggle?: () => void;
  expanded?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const canPick = tabs.length > 1;
  const showing = canPick && open;
  const menu = usePopupMenu(showing, () => setOpen(false));
  useEffect(() => {
    if (!canPick) setOpen(false);
  }, [canPick]);
  const choose = (tabId: string) => {
    menu.dismiss();
    onSelect(tabId);
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>('.dock-panel:not([inert]) [role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true });
    });
  };
  return (
    <div ref={menu.root} className="workspace-picker">
      <button
        type="button"
        className="icon-button"
        ref={menu.trigger}
        aria-label={label}
        title={canPick ? t('已打开的标签页') : label}
        aria-haspopup={canPick ? 'menu' : undefined}
        aria-expanded={canPick ? showing : expanded}
        aria-controls={showing ? id : undefined}
        onClick={() => (canPick ? setOpen(!open) : onToggle?.())}
        onKeyDown={(event) => {
          if (canPick && event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name={onToggle ? 'panel-right' : 'chevron-down'} size={onToggle ? 18 : 15} />
      </button>
      {showing && (
        <div
          id={id}
          role="menu"
          aria-label={t('已打开的标签页')}
          data-task-overview-open
          className="task-overview-popover workspace-tab-picker"
          onKeyDown={(event) => {
            if (event.key === 'Tab') menu.dismiss();
            else menu.onMenuKeyDown(event);
          }}
        >
          <h2>{t('已打开的标签页')}</h2>
          {tabs.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={item.id === activeId}
              className="task-overview-row"
              title={item.tooltip ?? item.title}
              onClick={() => choose(item.id)}
            >
              <Icon name={item.icon ?? 'file'} size={16} />
              <span>{item.title}</span>
              {item.id.startsWith('page:') && item.title === t('新标签页') && (
                <small>{index + 1}</small>
              )}
              <span className="workspace-tab-check" aria-hidden="true">
                {item.id === activeId ? '✓' : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
