import { t } from '../i18n.js';
import {
  useId,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { DialogLayer } from '../ui/dialog-layer.js';
import './primitives.css';
import { Icon } from '../icons.js';
import { useDialogFocus } from '../ui/focus-surface.js';
import { usePopupMenu } from '../ui/popup-menu.js';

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
  const menu = usePopupMenu(open, () => setOpen(false));
  const menuId = useId();

  return (
    <div className="hp-menu-root" ref={menu.root}>
      <button
        ref={menu.trigger}
        type="button"
        className="hp-icon-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => menu.onTriggerKeyDown(event, () => setOpen(true))}
      >
        {trigger ?? <Icon name="more" size={16} />}
      </button>
      {open ? (
        <div
          id={menuId}
          className={join('hp-menu-surface', align === 'left' && 'hp-menu-surface--left')}
          role="menu"
          aria-label={label}
          onKeyDown={menu.onMenuKeyDown}
        >
          {items.map((item, index) =>
            item === 'separator' ? (
              <div key={`sep-${index}`} className="hp-menu-separator" role="separator" />
            ) : (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="hp-menu-item"
                data-danger={item.danger}
                disabled={item.disabled}
                onClick={() => {
                  menu.dismiss();
                  item.onSelect();
                }}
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
  className,
  children,
  footer,
  onClose,
}: {
  open: boolean;
  title: string;
  className?: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  const id = useId();
  const panelRef = useDialogFocus(open, onClose);

  if (!open) return null;
  return (
    <DialogLayer className="hp-dialog-backdrop" onDismiss={onClose}>
      <div
        className={join('hp-dialog', className)}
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
            <Icon name="close" size={16} />
          </IconButton>
        </div>
        <div className="hp-dialog-body">{children}</div>
        {footer ? <div className="hp-dialog-footer">{footer}</div> : null}
      </div>
    </DialogLayer>
  );
}
