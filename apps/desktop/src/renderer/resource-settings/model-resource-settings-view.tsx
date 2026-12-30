import { t } from '../i18n.js';
import { Icon } from '../icons.js';
import { useState } from 'react';
import { chatModelNames } from '../features/chat/chat-model-names.js';

import { ApiConnectionEditor } from './api-connection-editor.js';
import {
  ConnectionStart,
  ConnectionSummary,
  useConnectionListFocus,
} from './connection-overview.js';
import type { ConnectionService } from './connection-services.js';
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
  const [service, setService] = useState<ConnectionService>();
  const showList = apiEditor === undefined && !modelEditor && !bulkConnection;
  const list = useConnectionListFocus(showList, catalog.revision);
  const start = (preset?: ConnectionService) => {
    setService(preset);
    setApiEditor(null);
  };
  return (
    <section
      {...list}
      className="model-resource-settings"
      aria-label={section === 'pools' ? t('模型角色池') : t('API 与模型')}
    >
      <header className="resource-heading">
        <h1>{section === 'pools' ? t('模型角色池') : t('API 与模型')}</h1>
        {section === 'connections' && showList && (
          <div className="resource-actions">
            {onDone && catalog.models.length > 0 && (
              <button className="text-button" type="button" disabled={busy} onClick={onDone}>
                {t('完成设置')}
              </button>
            )}
            <button
              className="primary-button"
              data-open="new-api"
              disabled={!enabled || busy}
              onClick={() => start()}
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
      ) : showList ? (
        catalog.connections.length ? (
          <ConnectionSummary catalog={catalog} />
        ) : (
          <ConnectionStart disabled={!enabled || busy} onSelect={start} />
        )
      ) : null}
      {!enabled && <p className="model-reason">{t('凭据保护暂不可用。')}</p>}
      {(section === 'pools' || (showList && !!catalog.connections.length)) && (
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
          embeddingRole={role === 'EMBEDDING'}
          service={apiEditor ? undefined : service}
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
  const { providers } = chatModelNames(catalog);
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
                  <strong>{providers.get(connection.id)}</strong>
                  <small title={connection.endpoint}>{connection.endpoint}</small>
                </div>
                <div className="resource-actions">
                  <button
                    className="icon-button"
                    aria-label={`${t('编辑 API')} ${providers.get(connection.id)}`}
                    data-open={'api-' + connection.id}
                    title={t('编辑 API')}
                    disabled={busy}
                    onClick={() => setApiEditor(connection)}
                  >
                    <Icon name="edit" size={17} />
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`${t('移除 API')} ${providers.get(connection.id)}`}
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
                  data-open={'add-model-' + connection.id}
                  disabled={busy}
                  onClick={() => setModelEditor({ connection })}
                >
                  {t('添加模型')}
                </button>
                <button
                  className="text-button"
                  data-open={'bulk-' + connection.id}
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
