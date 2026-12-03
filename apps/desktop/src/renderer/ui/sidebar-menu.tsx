import { useId, useRef } from 'react';
import { Icon } from '../icons.js';
import { navigateMenu } from './menu-navigation.js';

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
  return (
    <div className="sidebar-menu">
      <button
        type="button"
        className="sidebar-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        popoverTarget={id}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          if (!panel.current?.matches(':popover-open')) event.currentTarget.click();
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
          if (event.newState === 'open')
            event.currentTarget.querySelector('button')?.focus({ preventScroll: true });
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            !event.currentTarget.parentElement?.contains(event.relatedTarget)
          )
            event.currentTarget.hidePopover();
        }}
        onKeyDown={navigateMenu}
      >
        {actions.map((action) => (
          <button
            key={action.label}
            type="button"
            role="menuitem"
            aria-description={action.description}
            title={action.description}
            onClick={() => {
              panel.current?.hidePopover();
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
