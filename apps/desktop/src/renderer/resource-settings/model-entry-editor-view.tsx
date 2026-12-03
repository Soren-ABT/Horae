import { ModelParameterFields } from '../model-parameter-fields.js';
import type { useModelEntryEditorController } from './model-entry-editor-controller.js';
export type ModelEntryEditorViewProps = ReturnType<typeof useModelEntryEditorController>;
export function ModelEntryEditorView({
  connection,
  onCancel,
  model,
  setModel,
  label,
  setLabel,
  parameters,
  setParameters,
  maxOutputTokens,
  setMaxOutputTokens,
  contextTokens,
  setContextTokens,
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
      aria-label="模型配置"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy}>
        <div className="form-columns">
          <label>
            模型 ID
            <input
              required
              value={model}
              maxLength={200}
              autoComplete="off"
              placeholder="例如 deepseek-flash"
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label>
            显示名称
            <input
              value={label}
              maxLength={128}
              placeholder="与模型相同"
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        <ModelEntryEditorFormColumns
          {...{
            connection,
            label,
            parameters,
            setParameters,
            maxOutputTokens,
            setMaxOutputTokens,
            contextTokens,
            setContextTokens,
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
            取消
          </button>
          <button className="primary-button" type="submit">
            {busy ? '保存中…' : '保存模型'}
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
  | 'label'
  | 'parameters'
  | 'setParameters'
  | 'maxOutputTokens'
  | 'setMaxOutputTokens'
  | 'contextTokens'
  | 'setContextTokens'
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
  parameters,
  setParameters,
  maxOutputTokens,
  setMaxOutputTokens,
  contextTokens,
  setContextTokens,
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
      <details>
        <summary>模型参数</summary>
        <div>
          <ModelParameterFields
            provider={connection.provider}
            value={parameters}
            onChange={setParameters}
          />
          <div className="form-columns">
            <label>
              输出 token 上限
              <input
                type="number"
                min={1}
                max={1000000}
                value={maxOutputTokens}
                onChange={(e) => setMaxOutputTokens(Number(e.target.value))}
              />
            </label>
            <label>
              上下文 token 上限
              <input
                type="number"
                min={1024}
                max={10000000}
                value={contextTokens}
                onChange={(e) => setContextTokens(Number(e.target.value))}
              />
            </label>
          </div>
          {connection.endpoint.startsWith('https://api.deepseek.com/anthropic') && (
            <small className="resource-status">DeepSeek 会忽略 Top-K。</small>
          )}
          <label>
            <input
              type="checkbox"
              checked={nativeTools}
              onChange={(e) => setNativeTools(e.target.checked)}
            />
            此模型支持原生工具调用与会话续接
          </label>
          <label>
            <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
            此模型支持图片输入，用于 PDF 页图、表格和公式核对
          </label>
          {connection.provider === 'openai' && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={embedding}
                  onChange={(e) => setEmbedding(e.target.checked)}
                />
                此模型提供 Embeddings 接口
              </label>
              {embedding && (
                <div className="resource-field-grid">
                  <label>
                    向量维度
                    <input
                      type="number"
                      min={1}
                      max={3072}
                      value={embeddingDimensions}
                      onChange={(e) => setEmbeddingDimensions(Number(e.target.value))}
                    />
                  </label>
                  <label>
                    向量模型版本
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
