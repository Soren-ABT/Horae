import { useEffect, useId, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Icon, type IconName } from '../icons.js';
import './ui.css';

export function SettingsPage({
  title,
  description,
  className,
  children,
}: {
  title: string;
  description?: string;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className={className ? 'st-page ' + className : 'st-page'} aria-labelledby={headingId}>
      <header className="st-page-head">
        <h1 id={headingId}>{title}</h1>
        {description ? <p>{description}</p> : null}
      </header>
      {children}
    </section>
  );
}

export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className="st-section" aria-labelledby={headingId}>
      <h2 id={headingId}>{title}</h2>
      {description ? <p className="st-section-desc">{description}</p> : null}
      {children}
    </section>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return <div className="st-card">{children}</div>;
}

export function SettingsRow({
  label,
  description,
  control,
  htmlFor,
  note,
}: {
  label: string;
  description?: ReactNode;
  control: ReactNode;
  htmlFor?: string;
  note?: ReactNode;
}) {
  return (
    <div className="st-row">
      <div className="st-row-copy">
        {htmlFor ? (
          <label htmlFor={htmlFor}>{label}</label>
        ) : (
          <span className="st-row-label">{label}</span>
        )}
        {description ? <p>{description}</p> : null}
        {note ? <p className="st-row-note">{note}</p> : null}
      </div>
      <div className="st-row-control">{control}</div>
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="st-switch"
      data-on={checked ? 'true' : 'false'}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
  description?: string;
}

/** One tab stop per radio group. Within a menu, vertical arrows stay with the parent menu. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  menu = false,
  className = 'st-segmented',
  disabled = false,
}: {
  value: T | null;
  options: readonly SegmentOption<T>[];
  onChange: (next: T) => void;
  label: string;
  menu?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  if (!options.length) return null;
  const selected = options.findIndex((option) => option.value === value);
  const index = Math.max(0, selected);
  const style = {
    '--segment-count': options.length,
    '--segment-index': index,
  } as CSSProperties;
  return (
    <div
      className={className + ' segment-track'}
      style={style}
      role={menu ? 'group' : 'radiogroup'}
      aria-label={label}
    >
      <span className="segment-indicator" aria-hidden="true" hidden={selected < 0} />
      {options.map((option, position) => (
        <button
          key={option.value}
          type="button"
          role={menu ? 'menuitemradio' : 'radio'}
          disabled={disabled}
          tabIndex={position === index ? 0 : -1}
          aria-checked={value === option.value}
          aria-description={option.description}
          title={option.description}
          className={value === option.value ? 'is-selected' : undefined}
          onClick={() => {
            if (option.value !== value) onChange(option.value);
          }}
          onKeyDown={(event) => {
            if (
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey
            )
              return;
            const key = event.key;
            if (menu && key !== 'ArrowLeft' && key !== 'ArrowRight') return;
            const last = options.length - 1;
            let next: number;
            if (key === 'Home') next = 0;
            else if (key === 'End') next = last;
            else if (key === 'ArrowLeft' || key === 'ArrowUp')
              next = (position + last) % options.length;
            else if (key === 'ArrowRight' || key === 'ArrowDown')
              next = (position + 1) % options.length;
            else return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.parentElement
              ?.querySelectorAll('button')
              [next]?.focus({ preventScroll: true });
            const choice = options[next];
            if (choice && choice.value !== value) onChange(choice.value);
          }}
        >
          {option.icon && <Icon name={option.icon} size={16} />}
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Select<T extends string>({
  id,
  value,
  options,
  onChange,
  label,
}: {
  id?: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <span className="st-select">
      <select
        id={id}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <Icon name="chevron" size={13} style={{ transform: 'rotate(90deg)' }} />
    </span>
  );
}

export function NumberField({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  onChange,
}: {
  id?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const parsed = Math.round(Number(draft));
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const next = Math.min(max, Math.max(min, parsed));
    setDraft(String(next));
    if (next !== value) onChange(next);
  };
  return (
    <span className="st-number">
      <input
        id={id}
        type="number"
        aria-label={label}
        value={draft}
        min={min}
        max={max}
        step={step}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
      />
      {unit ? <span className="st-unit">{unit}</span> : null}
    </span>
  );
}
