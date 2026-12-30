import { t } from '../../i18n.js';
import { useState } from 'react';
import { Icon } from '../../icons.js';
import type { LibraryFilter, LibrarySearchScope } from './library-query.js';
import './library-search.css';
export function LayoutIcon({ list = false }: { list?: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path
        d={list ? 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01' : 'M4 6h16M7 12h10M10 18h4'}
      />
    </svg>
  );
}

export function LibrarySearch({
  query,
  setQuery,
  scope,
  setScope,
  invalid,
  typeFilter,
  changeFilter,
}: {
  query: string;
  setQuery: (value: string) => void;
  scope: LibrarySearchScope;
  setScope: (value: LibrarySearchScope) => void;
  invalid: boolean;
  typeFilter: LibraryFilter;
  changeFilter: (value: LibraryFilter) => void;
}) {
  const [composition, setComposition] = useState<string | null>(null);
  const content = scope === 'content';
  return (
    <>
      <div className="library-search">
        <Icon name="search" />

        <input
          aria-label={content ? t('搜索资料正文') : t('搜索资料名称')}
          aria-invalid={invalid || undefined}
          value={composition ?? query}
          maxLength={256}
          placeholder={content ? t('在本机搜索正文') : t('搜索名称、路径或来源')}
          onCompositionStart={(event) => setComposition(event.currentTarget.value)}
          onCompositionEnd={(event) => {
            setComposition(null);
            setQuery(event.currentTarget.value);
          }}
          onChange={(event) => {
            if ((event.nativeEvent as InputEvent).isComposing) setComposition(event.target.value);
            else setQuery(event.target.value);
          }}
        />
        {query && (
          <button
            type="button"
            aria-label={t('清空搜索')}
            onClick={(event) => {
              setComposition(null);
              setQuery('');
              event.currentTarget.parentElement?.querySelector('input')?.focus();
            }}
          >
            <Icon name="close" size={14} />
          </button>
        )}
        <select
          className="library-search-scope"
          aria-label={t('搜索范围')}
          value={scope}
          onChange={(event) => {
            setScope(event.currentTarget.value as LibrarySearchScope);
            event.currentTarget.parentElement?.querySelector('input')?.focus();
          }}
        >
          <option value="metadata">{t('名称')}</option>
          <option value="content">{t('正文')}</option>
        </select>
      </div>
      {typeFilter !== 'all' && (
        <button
          className="library-clear-type"
          onClick={() => changeFilter('all')}
          aria-label={t('清除类型筛选')}
        >
          {{ markdown: 'Markdown', text: t('纯文本'), pdf: 'PDF' }[typeFilter]}
          <Icon name="close" size={13} />
        </button>
      )}
    </>
  );
}
