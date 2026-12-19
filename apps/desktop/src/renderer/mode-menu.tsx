import { t } from './i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import type { Mode } from '../shared/types.js';
import { modes, modePresentation } from './presentation.js';

export function ModeMenu({
  mode,
  onChange,
  className = '',
}: {
  mode: Mode;
  onChange: (mode: Mode) => void;
  className?: string;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [above, setAbove] = useState(false);
  const selected = modePresentation(mode);
  const show = () => {
    const rect = trigger.current?.getBoundingClientRect();
    setAbove(!!rect && window.innerHeight - rect.bottom < 290 && rect.top > 290);
    setActive(
      Math.max(
        0,
        modes.findIndex((item) => item.id === mode),
      ),
    );
    setOpen(true);
  };
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  useEffect(() => {
    if (open) options.current[active]?.focus();
  }, [open, active]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <div
      className={`mode-menu-root ${className}`}
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="mode-menu-trigger"
        ref={trigger}
        aria-label={t('工作模式')}
        title={t('当前模式：{name}', { name: t(selected.title) })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show();
          } else if (event.key === 'Escape') close();
        }}
      >
        <span>{t(selected.title)}</span>
      </button>
      {open && (
        <div
          id={id}
          className={`mode-menu-panel${above ? ' mode-menu-above' : ''}`}
          role="menu"
          aria-label={t('工作模式')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close(true);
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setActive(
                (index) =>
                  (index + (event.key === 'ArrowDown' ? 1 : -1) + modes.length) % modes.length,
              );
            } else if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              setActive(event.key === 'Home' ? 0 : modes.length - 1);
            } else if (event.key === 'Tab') close(true);
          }}
        >
          {modes.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              aria-checked={item.id === mode}
              className="mode-menu-option"
              tabIndex={index === active ? 0 : -1}
              ref={(element) => {
                options.current[index] = element;
              }}
              onFocus={() => setActive(index)}
              onClick={() => {
                onChange(item.id);
                close(true);
              }}
            >
              <span className="mode-menu-option-copy">
                <strong>{item.title}</strong>
                <small>{t(item.description)}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
