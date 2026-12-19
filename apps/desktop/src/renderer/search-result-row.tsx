import type { Dispatch, SetStateAction } from 'react';
import { Icon } from './icons.js';
import type { ResultRow } from './search-palette-types.js';
type RowProps = {
  row: ResultRow;
  selectedKey: string | null;
  setSelectedKey: Dispatch<SetStateAction<string | null>>;
  dismiss: (invoke?: () => void) => void;
};
export function SearchResultRow({ row, selectedKey, setSelectedKey, dismiss }: RowProps) {
  return (
    <button
      key={row.key}
      type="button"
      className={
        'search-result' +
        (row.excerpt ? ' search-message-result' : '') +
        (selectedKey === row.key ? ' is-selected' : '')
      }
      data-search-result={row.key}
      disabled={row.disabled}
      title={
        row.disabled ? row.detail : [row.label, !row.chip && row.detail].filter(Boolean).join('\n')
      }
      onFocus={() => setSelectedKey(row.key)}
      onClick={() => {
        if (!row.disabled) dismiss(row.invoke);
      }}
    >
      <span className="search-result-icon">
        <Icon name={row.icon} size={16} />
      </span>
      {row.excerpt ? (
        <span className="search-result-copy">
          <strong>{row.label}</strong>
          <span className="search-message-excerpt">
            {row.excerpt.start >= 0 &&
            row.excerpt.end > row.excerpt.start &&
            row.excerpt.end <= row.excerpt.text.length ? (
              <>
                {row.excerpt.text.slice(0, row.excerpt.start)}
                <mark>{row.excerpt.text.slice(row.excerpt.start, row.excerpt.end)}</mark>
                {row.excerpt.text.slice(row.excerpt.end)}
              </>
            ) : (
              row.excerpt.text
            )}
          </span>
          <small>{row.detail}</small>
        </span>
      ) : (
        <>
          <span className="search-result-copy">
            <strong>{row.label}</strong>
          </span>
          {row.detail &&
            (row.chip ? (
              <kbd className="search-result-key">{row.detail}</kbd>
            ) : (
              <span className="search-result-meta">{row.detail}</span>
            ))}
        </>
      )}
    </button>
  );
}
