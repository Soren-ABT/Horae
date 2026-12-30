import { t } from './i18n.js';
import type { ReactNode } from 'react';
import {
  categoryLabel,
  type Group,
  type Category,
  type MetadataDomain,
  type SearchPaletteProps,
  type ResultRow,
  type Cursor,
} from './search-palette-types.js';
type MetadataProps = {
  domain: MetadataDomain;
  group: Group;
  category: Category;
  scope: SearchPaletteProps['fileScope'];
  fileScopeStatus: NonNullable<SearchPaletteProps['fileScopeStatus']>;
  props: {
    fileScopeMessage: SearchPaletteProps['fileScopeMessage'];
    onRetryFileScope: SearchPaletteProps['onRetryFileScope'];
  };
  renderRow: (row: ResultRow) => ReactNode;
  onLoad: (cursor?: Cursor) => void;
};
export function SearchMetadataGroup({
  domain,
  group,
  category,
  scope,
  fileScopeStatus,
  props,
  renderRow,
  onLoad,
}: MetadataProps) {
  const noScope = domain === 'files' && (!scope || fileScopeStatus !== 'ready');
  // In 全部, empty sections would push real hits below the fold; a single
  // category still explains why it has nothing.
  if (
    category === 'all' &&
    !group.loading &&
    !group.error &&
    (noScope ? fileScopeStatus === 'unavailable' : group.items.length === 0)
  )
    return null;
  return (
    <section
      className="search-result-group"
      aria-label={t('{label}搜索结果', { label: categoryLabel(domain) })}
      key={domain}
    >
      <header>
        <h2>{categoryLabel(domain)}</h2>
        {(group.error || group.loading || (noScope && fileScopeStatus === 'loading')) && (
          <span className="search-group-count">{group.error ? t('未完成') : t('查询中…')}</span>
        )}
      </header>
      {noScope ? (
        fileScopeStatus === 'error' ? (
          <div className="search-group-error" role="alert">
            <p>{props.fileScopeMessage ?? t('项目文件范围读取失败，请重试。')}</p>
            {props.onRetryFileScope && (
              <button type="button" onClick={props.onRetryFileScope}>
                {t('重新读取文件范围')}
              </button>
            )}
          </div>
        ) : (
          <p className="search-group-note" role="status">
            {props.fileScopeMessage ??
              (fileScopeStatus === 'loading'
                ? t('正在核对当前项目快照…')
                : t('先选择已导入项目，或打开绑定项目快照的任务。'))}
          </p>
        )
      ) : group.error ? (
        <div className="search-group-error" role="alert">
          <p>{group.error}</p>
          <button type="button" onClick={() => onLoad()}>
            {t('重新搜索{label}', { label: categoryLabel(domain) })}
          </button>
          {domain === 'files' && props.onRetryFileScope && (
            <button type="button" onClick={props.onRetryFileScope}>
              {t('重新读取文件范围')}
            </button>
          )}
        </div>
      ) : (
        <>
          {group.items.map(renderRow)}
          {group.loading && (
            <p className="search-group-note" role="status">
              {t('正在查询{label}…', { label: categoryLabel(domain) })}
            </p>
          )}
          {!group.loading && group.total === 0 && (
            <p className="search-group-note">
              {t('没有匹配的{label}', { label: categoryLabel(domain) })}
            </p>
          )}
          {group.nextCursor && (
            <div className="search-group-more">
              <span>{t('仍有匹配未载入')}</span>
              <button
                type="button"
                disabled={group.loading}
                onClick={() => onLoad(group.nextCursor!)}
              >
                {t('载入更多{label}', { label: categoryLabel(domain) })}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
