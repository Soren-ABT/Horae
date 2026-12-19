import { t } from '../i18n.js';
import { Icon } from '../icons.js';

import { ApiConnectionEditor } from './api-connection-editor.js';
import { ModelEntryEditor } from './model-entry-editor.js';

import type { useModelResourceSettingsController } from './model-resource-settings-controller.js';
import { BulkModelsForm } from './bulk-models-view.js';
import { ResourceMemberRow } from './resource-pool-rows.js';
import { RolePoolsPanel } from './role-pools-view.js';
export type ModelResourceSettingsViewProps = ReturnType<typeof useModelResourceSettingsController>;
export function ModelResourceSettingsView({
  execute,
  removeModel,
  removeApi,
  saveApi,
  saveModel,
  loadMemoryProjects,
  catalog,
  onChange,
  enabled,
  onDone,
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
  memoryProjects,
  error,
  busy,
  pool,
  memberIds,
  savePool,
  savePreferences,
}: ModelResourceSettingsViewProps) {
  return (
    <section
      className="model-resource-settings"
      aria-label={section === 'pools' ? t('模型角色池') : t('API 与模型')}
    >
      <header className="resource-heading">
        <h1>{section === 'pools' ? t('模型角色池') : t('API 与模型')}</h1>
        {section === 'connections' &&
          apiEditor === undefined &&
          !modelEditor &&
          !bulkConnection && (
            <div className="resource-actions">
              {onDone && catalog.models.length > 0 && (
                <button className="text-button" type="button" onClick={onDone}>
                  {t('完成设置')}
                </button>
              )}
              <button
                className="primary-button"
                disabled={!enabled || busy}
                onClick={() => setApiEditor(null)}
              >
                <Icon name="plus" size={16} /> {t('添加 API')}
              </button>
            </div>
          )}
      </header>
      {section === 'pools' ? (
        <p className="resource-lead">
          {t('按用途选择模型。新增模型只对新会话生效，已有会话可手动更新。')}
        </p>
      ) : apiEditor === undefined && !modelEditor && !bulkConnection ? (
        <p className="resource-lead">
          {catalog.connections.length
            ? `${catalog.connections.length} 个连接 · ${catalog.models.length} 个模型`
            : t('连接服务后，就可以选择聊天模型。')}
        </p>
      ) : null}
      {!enabled && <p className="model-reason">{t('凭据保护暂不可用。')}</p>}
      {(section === 'pools' || (apiEditor === undefined && !modelEditor && !bulkConnection)) && (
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
            memoryProjects,
            busy,
            pool,
            memberIds,
            savePool,
            savePreferences,
          }}
        />
      )}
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
          role={role}
          autoDiscover={section === 'connections'}
          connection={modelEditor.connection}
          onCancel={() => setModelEditor(null)}
          onSave={saveModel}
        />
      )}
      {bulkConnection && (
        <BulkModelsForm
          key={bulkConnection.id}
          connection={bulkConnection}
          role={role}
          existing={catalog.models
            .filter((m) => m.apiConnectionId === bulkConnection.id)
            .map((m) => m.model)}
          onSave={execute}
          onClose={() => setBulkConnection(null)}
        />
      )}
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
                  <small title={connection.endpoint}>{connection.endpoint}</small>
                </div>
                <div className="resource-actions">
                  <button
                    className="icon-button"
                    aria-label={`${t('编辑 API')} ${connection.label}`}
                    title={t('编辑 API')}
                    disabled={busy}
                    onClick={() => setApiEditor(connection)}
                  >
                    <Icon name="edit" size={17} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`${t('移除 API')} ${connection.label}`}
                    title={t('移除 API')}
                    disabled={busy}
                    onClick={() => removeApi(connection)}
                  >
                    <Icon name="trash" size={16} />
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
                    chooseForChat={() =>
                      savePreferences({ strategy: 'SINGLE', pinnedModelEntryId: model.id })
                    }
                    {...{ catalog, pool, busy, savePool, setModelEditor, removeModel }}
                  />
                ))}
              <div className="resource-api-add">
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => setModelEditor({ connection })}
                >
                  {t('添加模型')}
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setBulkConnection(connection);
                  }}
                >
                  {t('批量添加')}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}
