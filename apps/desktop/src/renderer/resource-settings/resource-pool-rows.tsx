import type { ModelEntrySummary } from '../../../../../packages/contracts/src/model-resources.js';
import { Icon } from '../icons.js';

import { ResourceModelTest } from './resource-model-test.js';

import { type ModelResourceSettingsViewProps } from './model-resource-settings-view.js';
export type NewModelConnectionRowProps = Pick<
  ModelResourceSettingsViewProps,
  | 'catalog'
  | 'onChange'
  | 'enabled'
  | 'setApiEditor'
  | 'setModelEditor'
  | 'addApiId'
  | 'setAddApiId'
  | 'busy'
>;
export function NewModelConnectionRow({
  catalog,
  enabled,
  setApiEditor,
  setModelEditor,
  addApiId,
  setAddApiId,
  busy,
}: NewModelConnectionRowProps) {
  return (
    <>
      <div className="resource-add-row">
        <select
          aria-label="新模型使用的 API"
          value={addApiId}
          onChange={(e) => setAddApiId(e.target.value)}
        >
          <option value="">选择 API 连接</option>
          {catalog.connections.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <button
          className="text-button"
          disabled={!addApiId || busy}
          onClick={() => {
            const connection = catalog.connections.find((item) => item.id === addApiId);
            if (connection) setModelEditor({ connection });
          }}
        >
          新建模型
        </button>
        <button
          className="text-button"
          disabled={!enabled || busy}
          onClick={() => setApiEditor(null)}
        >
          添加 API
        </button>
      </div>
    </>
  );
}
export type ExistingPoolMemberRowProps = Pick<
  ModelResourceSettingsViewProps,
  | 'catalog'
  | 'onChange'
  | 'addModelId'
  | 'setAddModelId'
  | 'busy'
  | 'pool'
  | 'memberIds'
  | 'savePool'
>;
export function ExistingPoolMemberRow({
  catalog,
  addModelId,
  setAddModelId,
  busy,
  pool,
  memberIds,
  savePool,
}: ExistingPoolMemberRowProps) {
  return (
    <>
      <div className="resource-add-row">
        <select
          aria-label="选择已有模型"
          value={addModelId}
          onChange={(e) => setAddModelId(e.target.value)}
        >
          <option value="">选择已有模型</option>
          {catalog.models
            .filter((item) => !memberIds.includes(item.id))
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.label} ·{' '}
                {catalog.connections.find((api) => api.id === item.apiConnectionId)?.label}
              </option>
            ))}
        </select>
        <button
          className="text-button"
          disabled={busy || !addModelId}
          onClick={() => {
            savePool({
              members: [...(pool?.members ?? []), { modelEntryId: addModelId }],
              defaultModelEntryId: pool?.defaultModelEntryId ?? addModelId,
            });
            setAddModelId('');
          }}
        >
          加入
        </button>
      </div>
    </>
  );
}
export type ResourceMemberRowProps = Pick<
  ModelResourceSettingsViewProps,
  'catalog' | 'pool' | 'busy' | 'savePool' | 'setModelEditor' | 'removeModel'
> & { model: ModelEntrySummary; inPool: boolean };
export function ResourceMemberRow({
  model,
  inPool,
  catalog,
  pool,
  busy,
  savePool,
  setModelEditor,
  removeModel,
}: ResourceMemberRowProps) {
  const connection = catalog.connections.find((item) => item.id === model.apiConnectionId);
  return (
    <div className="resource-member" key={model.id}>
      <div className="resource-member-info">
        <strong>{model.label}</strong>
        <small>
          {connection?.label ?? '连接已移除'} · {model.model}
        </small>
        {(!model.enabled || !connection?.enabled || !connection.hasCredential) && (
          <small className="resource-warning">暂不可用</small>
        )}
      </div>
      <div className="resource-actions">
        {inPool && (
          <button
            className="icon-button"
            aria-label={`设为默认 ${model.label}`}
            title={pool?.defaultModelEntryId === model.id ? '默认模型' : '设为默认'}
            aria-pressed={pool?.defaultModelEntryId === model.id}
            disabled={busy}
            onClick={() => savePool({ defaultModelEntryId: model.id })}
          >
            {pool?.defaultModelEntryId === model.id ? '●' : '○'}
          </button>
        )}
        <ResourceModelTest key={`${model.id}:${model.revision}`} model={model} />
        <button
          className="icon-button"
          aria-label={`编辑模型 ${model.label}`}
          disabled={busy || !connection}
          onClick={() => connection && setModelEditor({ connection, model })}
        >
          <Icon name="settings" size={16} />
        </button>
        <button
          className="icon-button"
          aria-label={`${inPool ? '移出角色' : '移除模型'} ${model.label}`}
          disabled={busy}
          onClick={() => removeModel(model, inPool)}
        >
          ×
        </button>
      </div>
    </div>
  );
}
