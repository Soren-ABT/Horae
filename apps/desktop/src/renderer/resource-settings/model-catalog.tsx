import { t } from '../i18n.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { menuOwnsKey } from '../ui/menu-navigation.js';
import type {
  ApiConnectionSummary,
  ModelCatalogResult,
} from '../../../../../packages/contracts/src/model-resources.js';

export function catalogMessage(result: ModelCatalogResult) {
  if (result.status === 'AVAILABLE')
    return result.models.length ? '' : t('服务返回了空列表，可以手动填写模型 ID。');
  if (result.code === 'AUTHENTICATION') return t('密钥被服务拒绝，请检查此 API 的密钥和权限。');
  if (result.code === 'TIMEOUT') return t('读取超时，可以重试或直接填写模型 ID。');
  if (result.status === 'UNSUPPORTED') return t('此 API 未提供模型列表，可以手动填写模型 ID。');
  return t('暂时无法读取列表，请检查地址，或手动填写模型 ID。');
}

export function useModelCatalog(connection: ApiConnectionSummary, autoRead: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{
    attempt: number;
    result: ModelCatalogResult;
  }>();
  const request = useRef<{ key: string; promise: Promise<ModelCatalogResult> } | null>(null);
  const { id, revision } = connection;
  const started = autoRead || attempt > 0;
  useEffect(() => {
    if (!started) return;
    let active = true;
    const key = JSON.stringify([id, revision, attempt]);
    if (request.current?.key !== key)
      request.current = {
        key,
        promise: window.horae.fetchModelCatalog({
          apiConnectionId: id,
          expectedRevision: revision,
        }),
      };
    void request.current.promise.then(
      (reply) => {
        if (active) setSettled({ attempt, result: reply });
      },
      () => {
        if (active)
          setSettled({
            attempt,
            result: { apiConnectionId: id, revision, models: [], status: 'FAILED' },
          });
      },
    );
    return () => {
      active = false;
    };
  }, [id, revision, started, attempt]);
  // Keep a usable selection during a refresh, never across connections or revisions.
  const result =
    settled?.result.apiConnectionId === id && settled.result.revision === revision
      ? settled.result
      : null;
  return {
    result,
    loading: started && (!result || settled?.attempt !== attempt),
    refresh: () => setAttempt((n) => n + 1),
  };
}

function CatalogSelect({
  models,
  model,
  onSelect,
}: {
  models: string[];
  model: string;
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = models.filter((id) => terms.every((term) => id.toLowerCase().includes(term)));
  return (
    <div
      className="catalog-options"
      onKeyDown={(event) => {
        if (!menuOwnsKey(event) || select.current?.matches(':open')) return;
        if (event.key === 'Escape' && query) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) {
            setQuery('');
            search.current?.focus({ preventScroll: true });
          }
        } else if (event.target === search.current && ['Enter', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat || !matches.length) return;
          if (event.key === 'Enter' && matches.length === 1) {
            onSelect(matches[0]!);
            setQuery('');
          }
          select.current?.focus();
        }
      }}
    >
      {(models.length > 7 || query) && (
        <input
          ref={search}
          type="search"
          aria-label={t('筛选 API 模型')}
          placeholder={t('搜索模型 ID')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <label>
        {t('模型')}
        <select
          ref={select}
          required
          aria-label={t('API 返回的模型')}
          value={model}
          onChange={(event) => onSelect(event.target.value)}
        >
          <option value="">
            {matches.length
              ? t('从 {count} 个模型中选择', { count: matches.length })
              : t('没有匹配的模型')}
          </option>
          {model && !matches.includes(model) && (
            <option value={model}>{t('{model}（当前选择）', { model })}</option>
          )}
          {matches.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </label>
      {query && !!model && (
        <small role="status">{t('匹配 {count} 个模型', { count: matches.length })}</small>
      )}
    </div>
  );
}

export function ModelCatalogPicker({
  connection,
  autoRead,
  model,
  onSelect,
}: {
  connection: ApiConnectionSummary;
  autoRead: boolean;
  model: string;
  onSelect: (id: string) => void;
}) {
  const { result, loading, refresh } = useModelCatalog(connection, autoRead);
  const [manual, setManual] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const focusChoice = useRef(false);
  const showList = !!result?.models.length && !manual;
  useLayoutEffect(() => {
    if (!focusChoice.current) return;
    focusChoice.current = false;
    picker.current?.querySelector<HTMLElement>(showList ? 'select' : 'input')?.focus();
  }, [showList]);
  return (
    <div className="api-model-catalog" ref={picker}>
      <div className="api-catalog-heading">
        <strong>{connection.label}</strong>
        <button
          type="button"
          className="text-button"
          aria-disabled={loading}
          onClick={() => {
            if (!loading) refresh();
          }}
        >
          {loading ? t('读取中…') : result ? t('刷新模型列表') : t('读取模型列表')}
        </button>
      </div>
      {showList && result ? (
        <CatalogSelect models={result.models} model={model} onSelect={onSelect} />
      ) : (
        <label>
          {t('模型 ID')}
          <input
            required
            value={model}
            maxLength={200}
            autoComplete="off"
            placeholder={t('填写服务提供的模型 ID')}
            onFocus={() => setManual(true)}
            onChange={(e) => {
              setManual(true);
              onSelect(e.target.value);
            }}
          />
        </label>
      )}
      {!!result?.models.length && (
        <button
          type="button"
          className="text-button catalog-input-mode"
          onClick={() => {
            focusChoice.current = true;
            setManual(!manual);
          }}
        >
          {showList ? t('手动输入 ID') : t('从列表选择')}
        </button>
      )}
      {!loading && result && !result.models.length && (
        <p role="status" className="resource-status">
          {catalogMessage(result)}
        </p>
      )}
    </div>
  );
}
