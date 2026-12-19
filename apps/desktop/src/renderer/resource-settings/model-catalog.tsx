import { t } from '../i18n.js';
import { useEffect, useRef, useState } from 'react';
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
  const [result, setResult] = useState<ModelCatalogResult | null>(null);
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
    setResult(null);
    void request.current.promise.then(
      (reply) => {
        if (active) setResult(reply);
      },
      () => {
        if (active) setResult({ apiConnectionId: id, revision, models: [], status: 'FAILED' });
      },
    );
    return () => {
      active = false;
    };
  }, [id, revision, started, attempt]);
  return { result, loading: started && !result, refresh: () => setAttempt((n) => n + 1) };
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
  const showList = !!result?.models.length && !manual;
  return (
    <div className="api-model-catalog">
      <div className="api-catalog-heading">
        <strong>{connection.label}</strong>
        <button type="button" className="text-button" disabled={loading} onClick={refresh}>
          {loading ? t('读取中…') : result ? t('刷新模型列表') : t('读取模型列表')}
        </button>
      </div>
      {showList && result ? (
        <label>
          {t('模型')}
          <select
            required
            aria-label={t('API 返回的模型')}
            value={result.models.includes(model) ? model : ''}
            onChange={(e) => onSelect(e.target.value)}
          >
            <option value="">
              {t('从')} {result.models.length} {t('个模型中选择')}
            </option>
            {result.models.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label>
          {t('模型 ID')}
          <input
            required
            value={model}
            maxLength={200}
            autoComplete="off"
            placeholder={t('填写服务提供的模型 ID')}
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
          onClick={() => setManual(!manual)}
        >
          {showList ? t('手动输入 ID') : t('从列表选择')}
        </button>
      )}
      {result && !result.models.length && (
        <p role="status" className="resource-status">
          {catalogMessage(result)}
        </p>
      )}
    </div>
  );
}
