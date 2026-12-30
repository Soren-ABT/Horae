import { t } from '../../i18n.js';
import { useEffect, useId, useState } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { visibleElement } from '../../ui/focus-surface.js';
import { usePopupMenu } from '../../ui/popup-menu.js';

type Tab = { id: string; title: string; tooltip?: string; icon?: IconName };

/** Match the visible tab strip to the picker without renaming a page or exposing its draft URL. */
export function blankTabNumber(tab: Tab, index: number, count: number) {
  if (count <= 1 || !tab.id.startsWith('page:') || tab.title !== t('新标签页')) return;
  if (tab.tooltip && tab.tooltip !== tab.title) return;
  return index + 1;
}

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
    const source = menu.trigger.current;
    const scope = source?.closest('.dock-panel, .workspace') ?? document;
    menu.dismiss();
    onSelect(tabId);
    requestAnimationFrame(() => {
      const current = document.activeElement;
      if (current !== source && current !== document.body && visibleElement(current)) return;
      const tabs = scope.querySelectorAll<HTMLElement>(
        '.dock-tabs [role="tab"][aria-selected="true"]',
      );
      [...tabs].find(visibleElement)?.focus({ preventScroll: true });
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
          if (canPick) menu.onTriggerKeyDown(event, () => setOpen(true));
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
          onKeyDown={menu.onMenuKeyDown}
        >
          <h2>
            {t('已打开的标签页')}
            <span aria-hidden="true">{tabs.length}</span>
          </h2>
          <div className="workspace-tab-list" role="presentation">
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
                {blankTabNumber(item, index, tabs.length) && <small>{index + 1}</small>}
                <span className="workspace-tab-check" aria-hidden="true">
                  {item.id === activeId ? '✓' : ''}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
