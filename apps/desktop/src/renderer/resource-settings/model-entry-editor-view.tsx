import { t } from '../i18n.js';
import { isDeepSeekAnthropic } from '../../../../../packages/contracts/src/model-recommendation.js';
import { ContextTokenFields } from '../context-token-fields.js';
import { ModelParameterFields } from '../model-parameter-fields.js';
import { ModelCatalogPicker } from './model-catalog.js';
import { focusResourceEditor } from './resource-presentation.js';
import type { useModelEntryEditorController } from './model-entry-editor-controller.js';
import './model-recommendation.css';
export type ModelEntryEditorViewProps = ReturnType<typeof useModelEntryEditorController>;
export function ModelEntryEditorView({
  connection,
  creating,
  role,
  autoDiscover,
  onCancel,
  model,
  setModel,
  label,
  setLabel,
  parameters,
  setParameters,
  recommended,
  matches,
  applyRecommendation,
  maxOutputTokens,
  setMaxOutputTokens,
  contextTokens,
  setContextTokens,
  structuredText,
  setStructuredText,
  nativeTools,
  setNativeTools,
  vision,
  setVision,
  embedding,
  setEmbedding,
  embeddingDimensions,
  setEmbeddingDimensions,
  embeddingVersion,
  setEmbeddingVersion,
  busy,
  error,
  save,
}: ModelEntryEditorViewProps) {
  return (
    <form
      className="resource-form"
      aria-label={t('模型配置')}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy}>
        <h2 ref={focusResourceEditor} tabIndex={-1}>
          {creating ? (role ? t('添加模型') : t('添加聊天模型')) : t('编辑模型')}
        </h2>
        {creating && (
          <ModelCatalogPicker
            connection={connection}
            autoRead={autoDiscover}
            model={model}
            onSelect={setModel}
          />
        )}
        <div className={creating ? undefined : 'form-columns'}>
          {!creating && (
            <label>
              {t('模型 ID')}
              <input
                required
                readOnly={!creating}
                value={model}
                maxLength={200}
                autoComplete="off"
                placeholder={t('从列表选择，或填写服务提供的模型 ID')}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
          )}
          <label>
            {t('显示名称')}
            <input
              value={label}
              maxLength={128}
              placeholder={t('与模型相同')}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        {recommended && (
          <div className="model-recommendation">
            <small role="status">
              {matches
                ? t('已选推荐设置，1M 上下文、32,768 输出和原生工具。')
                : t('建议使用 1M 上下文、32,768 输出和原生工具。')}{' '}
              {t('当前连接的实际能力尚未验证。')}
              {!creating && <> {t('已有会话保留原配置，可在空闲时手动切换。')}</>}
            </small>
            {!matches && (
              <button type="button" className="text-button" onClick={applyRecommendation}>
                {t('采用推荐设置')}
              </button>
            )}
          </div>
        )}
        <ContextTokenFields value={contextTokens} onChange={setContextTokens}>
          <label>
            {t('输出 token 上限')}
            <input
              type="number"
              min={1}
              max={1000000}
              value={maxOutputTokens}
              onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
            />
          </label>
        </ContextTokenFields>
        <ModelEntryEditorFormColumns
          {...{
            connection,
            role,
            label,
            parameters,
            setParameters,
            structuredText,
            setStructuredText,
            nativeTools,
            setNativeTools,
            vision,
            setVision,
            embedding,
            setEmbedding,
            embeddingDimensions,
            setEmbeddingDimensions,
            embeddingVersion,
            setEmbeddingVersion,
          }}
        />
        <div className="resource-form-actions">
          <button type="button" className="text-button" onClick={onCancel}>
            {t('取消')}
          </button>
          <button className="primary-button" type="submit">
            {busy ? t('保存中…') : t('保存模型')}
          </button>
        </div>
      </fieldset>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

type ModelEntryEditorFormColumnsProps = Pick<
  ModelEntryEditorViewProps,
  | 'connection'
  | 'role'
  | 'label'
  | 'parameters'
  | 'setParameters'
  | 'structuredText'
  | 'setStructuredText'
  | 'nativeTools'
  | 'setNativeTools'
  | 'vision'
  | 'setVision'
  | 'embedding'
  | 'setEmbedding'
  | 'embeddingDimensions'
  | 'setEmbeddingDimensions'
  | 'embeddingVersion'
  | 'setEmbeddingVersion'
>;
function ModelEntryEditorFormColumns({
  connection,
  role,
  parameters,
  setParameters,
  structuredText,
  setStructuredText,
  nativeTools,
  setNativeTools,
  vision,
  setVision,
  embedding,
  setEmbedding,
  embeddingDimensions,
  setEmbeddingDimensions,
  embeddingVersion,
  setEmbeddingVersion,
}: ModelEntryEditorFormColumnsProps) {
  return (
    <>
      <details open={role === 'VISION' || role === 'EMBEDDING' ? true : undefined}>
        <summary>{t('模型参数')}</summary>
        <div>
          <ModelParameterFields
            provider={connection.provider}
            responses={!connection.backend && role !== 'EMBEDDING' && structuredText}
            value={parameters}
            onChange={setParameters}
          />
          {isDeepSeekAnthropic(connection) && (
            <small className="resource-status">{t('DeepSeek 会忽略 Top-K。')}</small>
          )}
          <label>
            <input
              type="checkbox"
              checked={nativeTools}
              onChange={(e) => setNativeTools(e.target.checked)}
            />
            {t('此模型支持原生工具调用与会话续接')}
          </label>
          <label>
            <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
            {t('此模型支持图片输入，用于 PDF 页图、表格和公式核对')}
          </label>
          {connection.provider === 'openai' && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={structuredText}
                  onChange={(e) => setStructuredText(e.target.checked)}
                />
                {t('此模型支持文本回复')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={embedding}
                  onChange={(e) => setEmbedding(e.target.checked)}
                />
                {t('此模型提供 Embeddings 接口')}
              </label>
              {embedding && (
                <div className="resource-field-grid">
                  <label>
                    {t('向量维度')}
                    <input
                      type="number"
                      min={1}
                      max={3072}
                      value={embeddingDimensions}
                      onChange={(e) => setEmbeddingDimensions(Number(e.target.value))}
                    />
                  </label>
                  <label>
                    {t('向量模型版本')}
                    <input
                      value={embeddingVersion}
                      onChange={(e) => setEmbeddingVersion(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      </details>
    </>
  );
}
