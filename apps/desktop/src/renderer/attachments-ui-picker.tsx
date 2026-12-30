import { t } from './i18n.js';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { DialogLayer } from './ui/dialog-layer.js';
import { ATTACHMENT_LIMITS } from '../../../../packages/contracts/src/attachments.js';
import type { KnowledgeLibraryPage } from '../../../../packages/contracts/src/knowledge-library.js';
import type { AttachmentDraftEntry } from './attachment-draft.js';
import { Icon } from './icons.js';
import { useDialogFocus } from './ui/focus-surface.js';
import { menuIndex, menuOwnsKey } from './ui/menu-navigation.js';

type RegisteredDocuments = NonNullable<AttachmentDraftEntry['documents']>;
const limit = ATTACHMENT_LIMITS.filesPerSelection;

function navigateDocuments(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!menuOwnsKey(event) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
  if (!(event.target instanceof HTMLInputElement)) return;
  event.preventDefault();
  event.stopPropagation();
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLInputElement>('input:not(:disabled)'),
  );
  const index = items.indexOf(event.target);
  items[menuIndex(event.key, index, items.length)]?.focus();
}

function useDocumentQuery() {
  const generation = useRef(0);
  const [query, setQuery] = useState(''),
    [page, setPage] = useState<KnowledgeLibraryPage | null>(null),
    [items, setItems] = useState<KnowledgeLibraryPage['items']>([]);
  const [error, setError] = useState(''),
    [loading, setLoading] = useState(false);
  const load = async (cursor?: NonNullable<KnowledgeLibraryPage['nextCursor']>) => {
    const token = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const result = await window.horae.queryKnowledgeLibrary({
        query,
        limit: 50,
        ...(cursor ? { cursor } : {}),
      });
      if (token !== generation.current) return;
      setPage(result);
      setItems((old) => (cursor ? [...old, ...result.items] : result.items));
    } catch (e) {
      if (token === generation.current) {
        setError(e instanceof Error ? e.message : String(e));
        setPage(null);
        setItems([]);
      }
    } finally {
      if (token === generation.current) setLoading(false);
    }
  };
  useEffect(() => {
    generation.current++;
    setPage(null);
    setError('');
    setLoading(true);
    setItems([]);
    const timer = setTimeout(() => void load(), 150);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [query]);
  return { query, setQuery, page, items, error, loading, load };
}
export function RegisteredAttachmentPicker({
  onClose,
  onSelect,
}: {
  onClose: () => void;
  onSelect: (docs: RegisteredDocuments) => void;
}) {
  const selectionKey = (item: RegisteredDocuments[number]) =>
    `${item.collectionId}:${item.generationHash}:${item.documentId}`;
  const [selected, setSelected] = useState<Record<string, RegisteredDocuments[number]>>({});

  const panel = useDialogFocus(true, onClose);
  const input = useRef<HTMLInputElement>(null);
  const { query, setQuery, page, items, error, loading, load } = useDocumentQuery();
  const count = Object.keys(selected).length;
  return (
    <DialogLayer
      className="attachment-picker-overlay"
      data-attachment-picker-open
      onDismiss={onClose}
    >
      <div
        className="attachment-picker"
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('从资料空间选择附件')}
        onKeyDown={navigateDocuments}
      >
        <header>
          <h2>{t('从资料空间选择')}</h2>
          <button type="button" aria-label={t('关闭资料选择')} onClick={onClose}>
            <Icon name="close" size={17} />
          </button>
        </header>
        <div className="attachment-picker-search">
          <Icon name="search" size={16} />
          <input
            ref={input}
            data-initial-focus
            type="search"
            aria-label={t('搜索可附加资料')}
            placeholder={t('搜索名称与来源')}
            value={query}
            maxLength={256}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="attachment-picker-list" aria-busy={loading}>
          {items.map((item) => {
            const ref = {
                collectionId: item.collectionId,
                generationHash: item.generationHash,
                documentId: item.id,
              },
              key = selectionKey(ref);
            return (
              <label key={key} title={item.path}>
                <input
                  type="checkbox"
                  aria-label={t('选择资料 {name}', { name: item.path })}
                  checked={!!selected[key]}
                  disabled={!selected[key] && count >= limit}
                  onChange={(event) =>
                    setSelected((old) => {
                      const next = { ...old };
                      if (event.target.checked) next[key] = ref;
                      else delete next[key];
                      return next;
                    })
                  }
                />
                <span>
                  {item.path}
                  <small>
                    {item.collectionLabel} ·{' '}
                    {item.mediaType === 'application/pdf' ? 'PDF' : t('文本')} ·{' '}
                    {(item.size / 1024).toFixed(1)} KiB
                  </small>
                </span>
              </label>
            );
          })}
          {!loading && !error && page?.total === 0 && (
            <p role="status" className="attachment-status">
              {query.trim() ? t('没有匹配的资料') : t('资料空间还没有文档')}
            </p>
          )}
          {error && (
            <p role="alert">
              {error}{' '}
              <button type="button" onClick={() => void load()}>
                {t('从头重试')}
              </button>
            </p>
          )}
          {loading && <p role="status">{t('正在查询资料…')}</p>}
          {page?.nextCursor && (
            <button type="button" disabled={loading} onClick={() => void load(page.nextCursor!)}>
              {t('更多资料 · {count} / {total}', { count: items.length, total: page.total })}
            </button>
          )}
        </div>
        <footer>
          <div>
            <small role="status">{t('已选 {count} / {limit}', { count, limit })}</small>
            {count > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelected({});
                  input.current?.focus();
                }}
              >
                {t('清空选择')}
              </button>
            )}
          </div>

          <button type="button" disabled={!count} onClick={() => onSelect(Object.values(selected))}>
            {t('附加所选资料')}
          </button>
        </footer>
      </div>
    </DialogLayer>
  );
}
