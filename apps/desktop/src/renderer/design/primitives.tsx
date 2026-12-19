import { t } from '../i18n.js';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import './primitives.css';
import { Icon } from '../icons.js';
import { useDialogFocus } from '../ui/focus-surface.js';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
type ButtonSize = 'sm' | 'md' | 'lg';

function join(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

export function Button({
  variant = 'secondary',
  size = 'md',
  busy = false,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  busy?: boolean;
}) {
  return (
    <button
      {...rest}
      type={rest.type ?? 'button'}
      className={join(
        'hp-button',
        `hp-button--${variant}`,
        size !== 'md' && `hp-button--${size}`,
        className,
      )}
      disabled={Boolean(rest.disabled) || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <span className="hp-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function IconButton({
  label,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      {...rest}
      type={rest.type ?? 'button'}
      aria-label={label}
      title={rest.title ?? label}
      className={join('hp-icon-button', className)}
    >
      {children}
    </button>
  );
}

export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'positive' | 'warning' | 'danger' | 'accent';
  children: ReactNode;
}) {
  return (
    <span className={join('hp-badge', tone !== 'neutral' && `hp-badge--${tone}`)}>{children}</span>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="hp-field" role="group" aria-labelledby={`${id}-label`}>
      <span className="hp-field-label" id={`${id}-label`}>
        {label}
      </span>
      {children}
      {error ? (
        <span className="hp-field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="hp-field-hint">{hint}</span>
      ) : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="hp-empty">
      <span className="hp-empty-title">{title}</span>
      {description ? <span>{description}</span> : null}
      {action}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return <span className="hp-spinner" role={label ? 'status' : undefined} aria-label={label} />;
}

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="hp-segmented" role="tablist" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="tab"
          aria-selected={option.id === value}
          className="hp-segmented-item"
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs({
  label,
  items,
  activeId,
  onSelect,
  onClose,
  onNew,
}: {
  label: string;
  items: ReadonlyArray<{ id: string; title: string }>;
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  onNew?: () => void;
}) {
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const ids = items.map((item) => item.id);
    if (!ids.length) return;
    const index = activeId ? ids.indexOf(activeId) : -1;
    const next =
      event.key === 'ArrowRight' ? (index + 1) % ids.length : (index - 1 + ids.length) % ids.length;
    const id = ids[next];
    if (id === undefined) return;
    event.preventDefault();
    onSelect(id);
  };
  return (
    <div className="hp-tabs" role="tablist" aria-label={label} onKeyDown={handleKeyDown}>
      {items.map((item) => (
        <span
          key={item.id}
          className="hp-tab"
          role="tab"
          aria-selected={item.id === activeId}
          tabIndex={item.id === activeId ? 0 : -1}
          onClick={() => onSelect(item.id)}
        >
          <span className="hp-tab-title">{item.title}</span>
          {onClose ? (
            <button
              type="button"
              className="hp-icon-button"
              aria-label={`关闭 ${item.title}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(item.id);
              }}
            >
              ×
            </button>
          ) : null}
        </span>
      ))}
      {onNew ? (
        <button
          type="button"
          className="hp-icon-button"
          aria-label={t('新建标签页')}
          onClick={onNew}
        >
          +
        </button>
      ) : null}
    </div>
  );
}

export type MenuEntry =
  | {
      id: string;
      label: string;
      onSelect: () => void;
      disabled?: boolean;
      danger?: boolean;
      shortcut?: string;
    }
  | 'separator';

export function Menu({
  label,
  items,
  align = 'right',
  trigger,
}: {
  label: string;
  items: ReadonlyArray<MenuEntry>;
  align?: 'left' | 'right';
  trigger?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const actionable = items.flatMap((item, index) =>
    item === 'separator' || item.disabled ? [] : [index],
  );
  const close = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open, close]);

  const move = (direction: 1 | -1) => {
    if (!actionable.length) return;
    const current = actionable.indexOf(activeIndex);
    const next =
      current < 0
        ? direction === 1
          ? 0
          : actionable.length - 1
        : (current + direction + actionable.length) % actionable.length;
    const index = actionable[next];
    if (index !== undefined) setActiveIndex(index);
  };

  const choose = (index: number) => {
    const item = items[index];
    if (!item || item === 'separator' || item.disabled) return;
    close();
    item.onSelect();
  };

  return (
    <div className="hp-menu-root" ref={rootRef}>
      <button
        type="button"
        className="hp-icon-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            move(1);
          }
        }}
      >
        {trigger ?? <Icon name="more" size={16} />}
      </button>
      {open ? (
        <div
          className={join('hp-menu-surface', align === 'left' && 'hp-menu-surface--left')}
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              close();
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              move(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              move(-1);
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              choose(activeIndex);
            }
          }}
        >
          {items.map((item, index) =>
            item === 'separator' ? (
              <div key={`sep-${index}`} className="hp-menu-separator" role="separator" />
            ) : (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="hp-menu-item"
                data-active={index === activeIndex}
                data-danger={item.danger}
                disabled={item.disabled}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => choose(index)}
              >
                <span>{item.label}</span>
                {item.shortcut ? <span className="hp-field-hint">{item.shortcut}</span> : null}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

export function Dialog({
  open,
  title,
  children,
  footer,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  const id = useId();
  const panelRef = useDialogFocus(open, onClose);

  if (!open) return null;
  return (
    <div
      className="hp-dialog-backdrop"
      onPointerDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="hp-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        ref={panelRef}
      >
        <div className="hp-dialog-header">
          <span className="hp-dialog-title" id={`${id}-title`}>
            {title}
          </span>
          <IconButton label={t('关闭')} onClick={onClose}>
            ×
          </IconButton>
        </div>
        <div className="hp-dialog-body">{children}</div>
        {footer ? <div className="hp-dialog-footer">{footer}</div> : null}
      </div>
    </div>
  );
}
