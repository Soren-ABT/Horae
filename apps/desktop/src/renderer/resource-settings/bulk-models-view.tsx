import { t } from '../i18n.js';
import { modelRecommendation } from '../../../../../packages/contracts/src/model-recommendation.js';
import { useRef, useState, type KeyboardEvent } from 'react';
import type {
  ApiConnectionSummary,
  ModelResourceCatalog,
  ResourceRole,
} from '../../../../../packages/contracts/src/model-resources.js';
import { catalogMessage, useModelCatalog } from './model-catalog.js';
import { focusResourceEditor, resourceError } from './resource-presentation.js';
import { ResourceEditorForm } from './resource-editor-form.js';
import { menuOwnsKey } from '../ui/menu-navigation.js';

function addModelsLabel(count: number) {
  if (!count) return t('添加');
  return count === 1 ? t('添加 1 个模型') : t('添加 {count} 个模型', { count });
}

function useBulkFilter() {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !value || !menuOwnsKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    setValue('');
    input.current?.focus();
  };
  return { input, value, setValue, onKeyDown };
}

type BulkModelsFormProps = {
  connection: ApiConnectionSummary;
  role: ResourceRole | null;
  existing: string[];
  onSave: (job: () => Promise<ModelResourceCatalog>) => Promise<ModelResourceCatalog>;
  onClose: () => void;
};

export function BulkModelsForm({
  connection,
  role,
  existing,
  onSave,
  onClose,
}: BulkModelsFormProps) {
  const { result, loading, refresh } = useModelCatalog(connection, true);
  const [selected, setSelected] = useState<string[]>([]);
  const [manual, setManual] = useState('');
  const filter = useBulkFilter();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const pending = useRef(false);
  const saved = new Set(existing);
  const ids = [
    ...new Set([
      ...selected,
      ...manual
        .split(/[\n,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ]),
  ].filter((id) => role || !saved.has(id));
  const recommended = ids.filter((id) => !saved.has(id) && modelRecommendation(connection, id));
  const matches =
    result?.models.filter((id) => id.toLowerCase().includes(filter.value.trim().toLowerCase())) ??
    [];
  const save = async () => {
    if (pending.current || !ids.length || ids.length > 64) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave(() =>
        window.horae.importModelEntries({
          apiConnectionId: connection.id,
          expectedApiRevision: connection.revision,
          models: ids,
          roles: role ? [role] : [],
        }),
      );
      onClose();
    } catch (e) {
      setError(resourceError(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <ResourceEditorForm
      busy={busy}
      onExit={onClose}
      className="resource-form"
      aria-label={t('批量添加模型')}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy}>
        <div className="api-catalog-heading">
          <h2 ref={focusResourceEditor} tabIndex={-1}>
            {connection.label} {t('的模型')}
          </h2>
          <button type="button" className="text-button" disabled={loading} onClick={refresh}>
            {loading ? t('读取中…') : t('刷新')}
          </button>
        </div>
        {!!result?.models.length && (
          <>
            <input
              ref={filter.input}
              type="search"
              aria-label={t('筛选 API 模型')}
              placeholder={t('搜索模型 ID')}
              value={filter.value}
              onChange={(event) => filter.setValue(event.target.value)}
              onKeyDown={filter.onKeyDown}
            />
            <div className="api-model-checklist" onKeyDown={filter.onKeyDown}>
              {matches.map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(id) || (!role && saved.has(id))}
                    disabled={!role && saved.has(id)}
                    onChange={(e) => {
                      const add = e.target.checked;
                      setSelected((prev) => (add ? [...prev, id] : prev.filter((x) => x !== id)));
                    }}
                  />
                  {id}
                  {!role && saved.has(id) && <small>{t('已添加')}</small>}
                </label>
              ))}
              {!matches.length && <small>{t('没有匹配的模型')}</small>}
            </div>
          </>
        )}
        {result && !result.models.length && (
          <p className="resource-status" role="status">
            {catalogMessage(result)}
          </p>
        )}
        <label>
          {t('手动添加模型 ID')}
          <textarea
            value={manual}
            rows={2}
            maxLength={12864}
            placeholder={t('每行一个模型 ID')}
            onChange={(e) => setManual(e.target.value)}
          />
        </label>
        {recommended.length > 0 && (
          <small className="resource-status" role="status">
            {t('将为 {models} 启用 1M 上下文、32,768 输出和原生工具。', {
              models: recommended.join(', '),
            })}{' '}
            {t('当前连接的实际能力尚未验证。')}
          </small>
        )}
        <div className="resource-form-actions">
          <button type="button" className="text-button" onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={!ids.length || ids.length > 64 || ids.some((id) => id.length > 200)}
          >
            {addModelsLabel(ids.length)}
          </button>
        </div>
        {ids.length > 64 && <p role="status">{t('每次最多添加 64 个模型。')}</p>}
        {error && (
          <p role="alert" className="inline-error">
            {error}
          </p>
        )}
      </fieldset>
    </ResourceEditorForm>
  );
}
