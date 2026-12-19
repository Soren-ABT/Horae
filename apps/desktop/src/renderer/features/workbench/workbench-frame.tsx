import { t } from '../../i18n.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { useWorkbenchLayout } from './project-directory-view.js';
import './workbench-frame.css';

export function WorkbenchButton({
  label,
  icon,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  icon: IconName;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="bench-tool"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={17} />
    </button>
  );
}

export function WorkbenchMore({
  label,
  icon = 'more',
  children,
}: {
  label: string;
  icon?: IconName;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const element = menu.current!;
    const outside = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) element.open = false;
    };
    document.addEventListener('pointerdown', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      element.open = false;
    };
  }, [open]);
  const dismiss = () => {
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector('summary')?.focus();
    }
  };
  return (
    <details
      ref={menu}
      className="bench-more"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && menu.current?.open) {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
    >
      <summary
        className="bench-tool"
        role="button"
        aria-expanded={open}
        aria-label={label}
        title={label}
      >
        <Icon name={icon} size={18} />
      </summary>
      <div
        className="bench-menu"
        onClick={(event) => {
          if ((event.target as Element).closest('button:not(:disabled)')) dismiss();
        }}
      >
        {children}
      </div>
    </details>
  );
}

export function WorkbenchFrame({
  leading,
  actions,
  sidebar,
  sidebarLabel = t('更改的文件'),
  compactTreeFirst = false,
  children,
}: {
  leading: ReactNode;
  actions: ReactNode;
  sidebar?: (visible: boolean, returnToContent: () => void) => ReactNode;
  sidebarLabel?: string;
  compactTreeFirst?: boolean;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [compact, setCompact] = useState(false);
  const [wideOpen, setWideOpen] = useWorkbenchLayout()!;
  const [narrowOpen, setNarrowOpen] = useState(compactTreeFirst);
  const visible = !!sidebar && (compact ? narrowOpen : wideOpen);
  useLayoutEffect(() => {
    const element = root.current!;
    const resize = () => {
      const width = element.clientWidth;
      if (!width) return;
      setCompact(width < 660);
      if (width >= 660) setNarrowOpen(compactTreeFirst);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [compactTreeFirst]);
  const returnToContent = () => {
    if (!compact) return;
    setNarrowOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const toggle = () => {
    if (!compact) {
      setWideOpen(!wideOpen);
      return;
    }
    if (narrowOpen) {
      returnToContent();
      return;
    }
    setNarrowOpen(true);
    requestAnimationFrame(() => {
      const target =
        rail.current?.querySelector<HTMLElement>('[aria-current="location"]') ??
        rail.current?.querySelector<HTMLElement>('input');
      target?.focus({ preventScroll: true });
    });
  };
  const label = visible ? t('隐藏文件树') : t('显示文件树');
  return (
    <div
      className="bench-frame"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && compact && visible) {
          event.preventDefault();
          event.stopPropagation();
          returnToContent();
        }
      }}
    >
      <div className="bench-toolbar">
        <div className="bench-leading">{leading}</div>
        <div className="bench-tools">
          {actions}
          {sidebar && (
            <button
              type="button"
              ref={trigger}
              className="bench-tool bench-tree-toggle"
              aria-label={label}
              title={label}
              aria-pressed={visible}
              aria-expanded={visible}
              aria-controls={id}
              onClick={toggle}
            >
              <Icon name="panel-right" size={17} />
            </button>
          )}
        </div>
      </div>
      <div className="bench-split">
        <div className="bench-main" hidden={compact && visible}>
          {children}
        </div>
        {sidebar && (
          <section
            className="bench-rail"
            id={id}
            ref={rail}
            hidden={!visible}
            aria-label={sidebarLabel}
            data-compact={compact || undefined}
          >
            {sidebar(visible, returnToContent)}
          </section>
        )}
      </div>
    </div>
  );
}
