import { useId, useRef } from 'react';
import { Icon } from '../icons.js';
import { focusMenuItem, menuOwnsKey, navigateMenu, type MenuStart } from './menu-navigation.js';

type Action = {
  label: string;
  description?: string;
  run: () => void;
};

/** The native popover escapes the scrolling sidebar and stays anchored to this row. */
export function SidebarMenu({
  label,
  menuLabel,
  actions,
}: {
  label: string;
  menuLabel: string;
  actions: Action[];
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const start = useRef<MenuStart>('first');
  const dismiss = () => {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };
  return (
    <div className="sidebar-menu">
      <button
        ref={trigger}
        type="button"
        className="sidebar-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-controls={id}
        popoverTarget={id}
        onKeyDown={(event) => {
          if (!menuOwnsKey(event) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
          event.preventDefault();
          event.stopPropagation();
          const position = event.key === 'ArrowUp' ? 'last' : 'first';
          if (panel.current?.matches(':popover-open')) focusMenuItem(panel.current, position);
          else {
            start.current = position;
            event.currentTarget.click();
          }
        }}
      >
        <Icon name="more" size={16} />
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="menu"
        aria-label={menuLabel}
        onToggle={(event) => {
          if (event.newState === 'open' && event.currentTarget.matches(':popover-open'))
            focusMenuItem(event.currentTarget, start.current);
          start.current = 'first';
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            !event.currentTarget.parentElement?.contains(event.relatedTarget)
          )
            event.currentTarget.hidePopover();
        }}
        onKeyDown={(event) => {
          if (!menuOwnsKey(event)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) dismiss();
          } else if (event.key === 'Tab') dismiss();
          else navigateMenu(event);
        }}
      >
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-description={action.description}
            title={action.description}
            onClick={() => {
              dismiss();
              action.run();
            }}
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
