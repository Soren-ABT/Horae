import { Icon } from '../icons.js';

import { ApiConnectionEditor } from './api-connection-editor.js';
import { ModelEntryEditor } from './model-entry-editor.js';

import type { useModelResourceSettingsController } from './model-resource-settings-controller.js';
import { BulkModelsForm } from './bulk-models-view.js';
import { ResourceMemberRow } from './resource-pool-rows.js';
import { RolePoolsPanel } from './role-pools-view.js';
export type ModelResourceSettingsViewProps = ReturnType<typeof useModelResourceSettingsController>;
export function ModelResourceSettingsView({
  removeModel,
  removeApi,
  saveApi,
  saveModel,
  importBulk,
  fetchBulk,
  loadMemoryProjects,
  catalog,
  onChange,
  enabled,
  section,
  role,
  setRole,
  apiEditor,
  setApiEditor,
  modelEditor,
  setModelEditor,
  addModelId,
  setAddModelId,
  addApiId,
  setAddApiId,
  bulkConnection,
  setBulkConnection,
  bulk,
  setBulk,
  bulkStatus,
  setBulkStatus,
  memoryProjects,
  error,
  busy,
  catalogRequest,
  pool,
  memberIds,
  savePool,
  savePreferences,
}: ModelResourceSettingsViewProps) {
  return (
    <section
      className="model-resource-settings"
      aria-label={section === 'pools' ? '模型角色池' : 'API 与模型'}
    >
      <header className="resource-heading">
        <h1>{section === 'pools' ? '模型角色池' : 'API 与模型'}</h1>
        {section === 'connections' && (
          <button
            className="primary-button"
            disabled={!enabled || busy}
            onClick={() => setApiEditor(null)}
          >
            <Icon name="plus" size={16} /> 添加 API
          </button>
        )}
      </header>
      <p className="resource-lead">
        {section === 'pools'
          ? '把模型分配到执行、指挥、推理等角色；没有配置时任务无法开始。'
          : '管理可复用的 API 连接、模型条目与调用参数。'}
      </p>
      {!enabled && <p className="model-reason">凭据保护暂不可用。</p>}
      <ResourceSections
        {...{
          removeModel,
          removeApi,
          loadMemoryProjects,
          catalog,
          onChange,
          enabled,
          section,
          role,
          setRole,
          setApiEditor,
          setModelEditor,
          addModelId,
          setAddModelId,
          addApiId,
          setAddApiId,
          setBulkConnection,
          setBulk,
          setBulkStatus,
          memoryProjects,
          busy,
          pool,
          memberIds,
          savePool,
          savePreferences,
        }}
      />
      {apiEditor !== undefined && (
        <ApiConnectionEditor
          key={apiEditor?.id ?? 'new-api'}
          initial={apiEditor ?? undefined}
          connections={catalog.connections}
          onCancel={() => setApiEditor(undefined)}
          onSave={saveApi}
        />
      )}
      {modelEditor && (
        <ModelEntryEditor
          key={modelEditor.model?.id ?? `new-model-${modelEditor.connection.id}`}
          initial={modelEditor.model}
          connection={modelEditor.connection}
          onCancel={() => setModelEditor(null)}
          onSave={saveModel}
        />
      )}
      <BulkModelsForm
        {...{
          importBulk,
          fetchBulk,
          onChange,
          role,
          bulkConnection,
          setBulkConnection,
          bulk,
          setBulk,
          bulkStatus,
          busy,
          catalogRequest,
        }}
      />
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
export type ResourceSectionsProps = Pick<
  ModelResourceSettingsViewProps,
  | 'removeModel'
  | 'removeApi'
  | 'loadMemoryProjects'
  | 'catalog'
  | 'onChange'
  | 'enabled'
  | 'section'
  | 'role'
  | 'setRole'
  | 'setApiEditor'
  | 'setModelEditor'
  | 'addModelId'
  | 'setAddModelId'
  | 'addApiId'
  | 'setAddApiId'
  | 'setBulkConnection'
  | 'setBulk'
  | 'setBulkStatus'
  | 'memoryProjects'
  | 'busy'
  | 'pool'
  | 'memberIds'
  | 'savePool'
  | 'savePreferences'
>;
export function ResourceSections({
  removeModel,
  removeApi,
  loadMemoryProjects,
  catalog,
  onChange,
  enabled,
  section,
  role,
  setRole,
  setApiEditor,
  setModelEditor,
  addModelId,
  setAddModelId,
  addApiId,
  setAddApiId,
  setBulkConnection,
  setBulk,
  setBulkStatus,
  memoryProjects,
  busy,
  pool,
  memberIds,
  savePool,
  savePreferences,
}: ResourceSectionsProps) {
  return (
    <>
      {section === 'pools' ? (
        <RolePoolsPanel
          {...{
            removeModel,
            loadMemoryProjects,
            catalog,
            onChange,
            enabled,
            role,
            setRole,
            setApiEditor,
            setModelEditor,
            addModelId,
            setAddModelId,
            addApiId,
            setAddApiId,
            memoryProjects,
            busy,
            pool,
            memberIds,
            savePool,
            savePreferences,
          }}
        />
      ) : (
        <div className="resource-api-list">
          {catalog.connections.map((connection) => (
            <article className="resource-api-card" key={connection.id}>
              <header className="resource-api-heading">
                <div>
                  <strong>{connection.label}</strong>
                  <small>{connection.endpoint}</small>
                </div>
                <div className="resource-actions">
                  <button
                    className="icon-button"
                    aria-label={`编辑 API ${connection.label}`}
                    disabled={busy}
                    onClick={() => setApiEditor(connection)}
                  >
                    <Icon name="settings" size={17} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`移除 API ${connection.label}`}
                    disabled={busy}
                    onClick={() => removeApi(connection)}
                  >
                    ×
                  </button>
                </div>
              </header>
              {catalog.models
                .filter((model) => model.apiConnectionId === connection.id)
                .map((model) => (
                  <ResourceMemberRow
                    key={model.id}
                    model={model}
                    inPool={false}
                    {...{ catalog, pool, busy, savePool, setModelEditor, removeModel }}
                  />
                ))}
              <div className="resource-api-add">
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => setModelEditor({ connection })}
                >
                  ＋ 添加模型
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setBulkConnection(connection);
                    setBulk('');
                    setBulkStatus('');
                  }}
                >
                  批量添加
                </button>
              </div>
            </article>
          ))}
          {!catalog.connections.length && (
            <p className="resource-empty">添加一个 API，即可配置多个模型。</p>
          )}
        </div>
      )}
    </>
  );
}
