import { type KeyboardEvent, useRef } from 'react';
import { Icon } from '../../icons.js';
import { IconButton } from '../../design/primitives.js';
import { t } from '../../i18n.js';
import './integration-search.css';

// Keep Tab order and native button/checkbox semantics. Arrow navigation only
// targets the primary result controls in this search, never a grant or submit.
export function navigateIntegrationResults(event: KeyboardEvent<HTMLElement>) {
  const { target, currentTarget: root, key, nativeEvent } = event;
  if (
    event.defaultPrevented ||
    nativeEvent.isComposing ||
    nativeEvent.keyCode === 229 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(target instanceof HTMLElement) ||
    !root.contains(target)
  )
    return;
  const query = target.hasAttribute('data-catalog-query');
  if (!query && !target.hasAttribute('data-catalog-result')) return;
  if (key === 'Enter' && target.matches('input[type="checkbox"]')) {
    // A checkbox inside a connection form must not submit that form.
    event.preventDefault();
    return;
  }
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
  if (query && key === 'ArrowUp') return;
  const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-catalog-result]:enabled'));
  const at = query ? -1 : rows.indexOf(target);
  const next =
    at === 0 && key === 'ArrowUp'
      ? root.querySelector<HTMLInputElement>('[data-catalog-query]')
      : rows[at + (key === 'ArrowDown' ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

export function IntegrationSearch({
  label,
  value,
  onChange,
  disabled = false,
  initialFocus = false,
  results = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  initialFocus?: boolean;
  results?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="integration-search">
      <Icon name="search" size={16} />
      <input
        type="search"
        data-catalog-query={results || undefined}
        aria-keyshortcuts={results ? 'ArrowDown' : undefined}
        aria-description={
          results ? t('按向下键进入搜索结果，在首项按向上键返回搜索框。') : undefined
        }
        data-initial-focus={initialFocus || undefined}
        ref={input}
        aria-label={label}
        placeholder={label}
        value={value}
        disabled={disabled}
        maxLength={256}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          if (event.key === 'Enter') event.preventDefault();
          if (event.key === 'Escape' && value) {
            event.preventDefault();
            onChange('');
          }
        }}
      />
      {value && (
        <IconButton
          label={t('清除搜索')}
          disabled={disabled}
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}
        >
          <Icon name="close" size={15} />
        </IconButton>
      )}
    </div>
  );
}
