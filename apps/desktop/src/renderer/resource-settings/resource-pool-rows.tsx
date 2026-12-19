import { t } from '../i18n.js';
import type {
  ModelEntrySummary,
  ResourceRole,
} from '../../../../../packages/contracts/src/model-resources.js';
import {
  resourceConnectionIssue,
  resourceRoleIssue,
} from '../../../../../packages/contracts/src/resource-eligibility.js';
import { roleIssueLabel } from './resource-presentation.js';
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
> & { role: ResourceRole };
export function NewModelConnectionRow({
  catalog,
  role,
  enabled,
  setApiEditor,
  setModelEditor,
  addApiId,
  setAddApiId,
  busy,
}: NewModelConnectionRowProps) {
  const connection = catalog.connections.find((item) => item.id === addApiId);
  const canCreate = connection && !resourceConnectionIssue(role, connection);
  return (
    <>
      <div className="resource-add-row">
        <select
          aria-label={t('新模型使用的 API')}
          value={addApiId}
          onChange={(e) => setAddApiId(e.target.value)}
        >
          <option value="">{t('选择 API 连接')}</option>
          {catalog.connections.map((item) => {
            const issue = resourceConnectionIssue(role, item);
            return (
              <option key={item.id} value={item.id} disabled={!!issue}>
                {item.label}
                {issue ? ' · ' + roleIssueLabel(issue) : ''}
              </option>
            );
          })}
        </select>
        <button
          className="text-button"
          disabled={!canCreate || busy}
          onClick={() => {
            if (canCreate) setModelEditor({ connection });
          }}
        >
          {t('新建模型')}
        </button>
        <button
          className="text-button"
          disabled={!enabled || busy}
          onClick={() => setApiEditor(null)}
        >
          {t('添加 API')}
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
> & { role: ResourceRole };
export function ExistingPoolMemberRow({
  catalog,
  role,
  addModelId,
  setAddModelId,
  busy,
  pool,
  memberIds,
  savePool,
}: ExistingPoolMemberRowProps) {
  const available = catalog.models
    .filter((item) => !memberIds.includes(item.id))
    .map((model) => {
      const api = catalog.connections.find((connection) => connection.id === model.apiConnectionId);
      return { model, api, issue: resourceRoleIssue(role, model, api) } as const;
    });
  const canAdd = available.some(({ model, issue }) => model.id === addModelId && !issue);
  if (available.length === 0) return null;
  return (
    <>
      <div className="resource-add-row">
        <select
          aria-label={t('选择已有模型')}
          value={addModelId}
          onChange={(e) => setAddModelId(e.target.value)}
        >
          <option value="">{t('选择已有模型')}</option>
          {available.map(({ model, api, issue }) => (
            <option key={model.id} value={model.id} disabled={!!issue}>
              {model.label} · {api?.label ?? t('连接已移除')}
              {issue ? ' · ' + roleIssueLabel(issue) : ''}
            </option>
          ))}
        </select>
        <button
          className="text-button"
          disabled={busy || !canAdd}
          onClick={() => {
            savePool({
              members: [...(pool?.members ?? []), { modelEntryId: addModelId }],
              defaultModelEntryId: pool?.defaultModelEntryId ?? addModelId,
            });
            setAddModelId('');
          }}
        >
          {t('加入')}
        </button>
      </div>
    </>
  );
}
export type ResourceMemberRowProps = Pick<
  ModelResourceSettingsViewProps,
  'catalog' | 'pool' | 'busy' | 'savePool' | 'setModelEditor' | 'removeModel'
> & { model: ModelEntrySummary; inPool: boolean; chooseForChat?: () => void };
export function ResourceMemberRow({
  model,
  inPool,
  chooseForChat,
  catalog,
  pool,
  busy,
  savePool,
  setModelEditor,
  removeModel,
}: ResourceMemberRowProps) {
  const connection = catalog.connections.find((item) => item.id === model.apiConnectionId);
  const issue = resourceRoleIssue(inPool && pool ? pool.role : 'CHAT', model, connection);
  const fixed = pool?.strategy === 'FIXED';
  return (
    <div className="resource-member" key={model.id}>
      <div className="resource-member-info">
        <strong>{model.label}</strong>
        {inPool || model.model !== model.label ? (
          <small>
            {inPool ? `${connection?.label ?? t('连接已移除')} · ` : ''}
            {model.model}
          </small>
        ) : null}
        {issue && <small className="resource-warning">{roleIssueLabel(issue)}</small>}
        {inPool && !issue && fixed && pool.defaultModelEntryId === model.id && (
          <small>{t('此角色的默认模型')}</small>
        )}
        {model.verification === 'FAILED' && (
          <small className="resource-warning">{t('上次连接测试未通过')}</small>
        )}
      </div>
      <div className="resource-actions">
        {chooseForChat && (
          <button
            type="button"
            className="text-button"
            aria-pressed={
              catalog.preferences.strategy === 'SINGLE' &&
              catalog.preferences.pinnedModelEntryId === model.id
            }
            disabled={busy || !!issue}
            onClick={chooseForChat}
          >
            {catalog.preferences.strategy === 'SINGLE' &&
            catalog.preferences.pinnedModelEntryId === model.id
              ? t('默认聊天模型')
              : t('设为聊天默认')}
          </button>
        )}
        {inPool && fixed && (
          <button
            className="icon-button"
            aria-label={t('设为默认 {name}', { name: model.label })}
            title={pool?.defaultModelEntryId === model.id ? t('默认模型') : t('设为默认')}
            aria-pressed={pool?.defaultModelEntryId === model.id}
            disabled={busy || !!issue}
            onClick={() => savePool({ defaultModelEntryId: model.id })}
          >
            {pool?.defaultModelEntryId === model.id ? '●' : '○'}
          </button>
        )}
        <ResourceModelTest key={`${model.id}:${model.revision}`} model={model} />
        <button
          className="icon-button"
          aria-label={`${t('编辑模型')} ${model.label}`}
          title={t('编辑模型')}
          disabled={busy || !connection}
          onClick={() => connection && setModelEditor({ connection, model })}
        >
          <Icon name="edit" size={16} />
        </button>
        <button
          className="icon-button"
          aria-label={`${inPool ? t('移出角色') : t('移除模型')} ${model.label}`}
          title={inPool ? t('移出角色') : t('移除模型')}
          disabled={busy}
          onClick={() => removeModel(model, inPool)}
        >
          <Icon name={inPool ? 'close' : 'trash'} size={16} />
        </button>
      </div>
    </div>
  );
}
