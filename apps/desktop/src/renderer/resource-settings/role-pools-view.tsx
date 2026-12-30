import { t } from '../i18n.js';
import { Icon } from '../icons.js';
import { eligibleMembers, resourceRoles, roleDescription } from './resource-presentation.js';
import {
  collaborationIcon,
  collaborationSelection,
  newChatIssue,
  resourceModelLabel,
} from '../resource-composer.js';
import type {
  ModelResourceCatalog,
  ResourceRole,
} from '../../../../../packages/contracts/src/model-resources.js';

import { type ModelResourceSettingsViewProps } from './model-resource-settings-view.js';
import { ResourcePreferencesPanel } from './resource-preferences-view.js';
import {
  NewModelConnectionRow,
  ExistingPoolMemberRow,
  ResourceMemberRow,
} from './resource-pool-rows.js';

function RoleStatus({ catalog, role }: { catalog: ModelResourceCatalog; role: ResourceRole }) {
  const pool = catalog.pools.find((candidate) => candidate.role === role);
  if (!pool?.members.length) return <span>{t(role === 'EMBEDDING' ? '可选' : '尚未配置')}</span>;
  const eligible = eligibleMembers(catalog, role);
  const count = eligible.length;
  const total = pool.members.length;
  const selected = eligible.find((model) => model.id === pool.defaultModelEntryId) ?? eligible[0];
  const assignment = pool.strategy === 'RANDOM' ? t('随机分配') : selected?.label;
  return (
    <span className={count < total ? 'resource-warning' : undefined}>
      {t('可分配 {count}/{total}', { count, total })}
      {count > 0 && assignment && <small title={assignment}>{assignment}</small>}
    </span>
  );
}

function StrategyPicker({
  catalog,
  savePreferences,
  busy,
}: Pick<RolePoolsPanelProps, 'catalog' | 'savePreferences' | 'busy'>) {
  const current = catalog.preferences.strategy;
  return (
    <div className="resource-strategy">
      {(['SINGLE', 'ULTRA'] as const).map((strategy) => (
        <button
          type="button"
          key={strategy}
          aria-pressed={current === strategy}
          disabled={busy}
          onClick={() => savePreferences(collaborationSelection(current, strategy))}
        >
          <Icon name={collaborationIcon(strategy)} />
          {strategy === 'ULTRA' ? 'Ultra' : t('单执行者')}
        </button>
      ))}
    </div>
  );
}

function NewChatDefaults({
  catalog,
  savePreferences,
  busy,
}: Pick<RolePoolsPanelProps, 'catalog' | 'savePreferences' | 'busy'>) {
  const { strategy, pinnedModelEntryId, ultraLargeModelEntryId, ultraSmallModelEntryId } =
    catalog.preferences;
  const hasExecutors = strategy === 'ULTRA' && (ultraLargeModelEntryId || ultraSmallModelEntryId);
  const issue = newChatIssue(catalog);
  return (
    <div className="resource-chat-defaults">
      <strong>{t('新会话默认')}</strong>
      <span>
        {strategy === 'ULTRA' ? 'Ultra' : t('单执行者')} · {resourceModelLabel(catalog)}
      </span>
      {(pinnedModelEntryId || hasExecutors) && (
        <button
          className="text-button"
          type="button"
          disabled={busy}
          onClick={() =>
            savePreferences({
              pinnedModelEntryId: null,
              ...(hasExecutors && { ultraLargeModelEntryId: null, ultraSmallModelEntryId: null }),
            })
          }
        >
          {t('取消指定模型')}
        </button>
      )}
      {issue && (
        <small className="resource-warning" role="status">
          {issue}
        </small>
      )}
    </div>
  );
}
export type RolePoolsPanelProps = Pick<
  ModelResourceSettingsViewProps,
  | 'removeModel'
  | 'loadMemoryProjects'
  | 'catalog'
  | 'onChange'
  | 'enabled'
  | 'role'
  | 'setRole'
  | 'setApiEditor'
  | 'setModelEditor'
  | 'addModelId'
  | 'setAddModelId'
  | 'addApiId'
  | 'setAddApiId'
  | 'memoryProjects'
  | 'busy'
  | 'pool'
  | 'memberIds'
  | 'savePool'
  | 'savePreferences'
>;
export function RolePoolsPanel({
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
}: RolePoolsPanelProps) {
  return (
    <>
      <>
        <NewChatDefaults {...{ catalog, savePreferences, busy }} />
        <div className="resource-pools">
          {resourceRoles.map((item) => (
            <button
              key={item.id}
              className="resource-pool-card"
              data-resource-role={item.id}
              aria-pressed={role === item.id}
              disabled={busy}
              onClick={() => {
                setRole(role === item.id ? null : item.id);
                setAddModelId('');
                setModelEditor(null);
                setApiEditor(undefined);
              }}
            >
              <Icon name={item.icon} size={18} />
              <strong>{t(item.label)}</strong>
              <RoleStatus catalog={catalog} role={item.id} />
            </button>
          ))}
        </div>
        {role && (
          <div className="resource-editor">
            <div className="resource-editor-heading">
              <h2>{t(resourceRoles.find((item) => item.id === role)?.label ?? '')}</h2>
              <button
                className="icon-button"
                aria-label={t('关闭角色配置')}
                disabled={busy}
                onClick={() => {
                  setRole(null);
                  setModelEditor(null);
                  setApiEditor(undefined);
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <p className="resource-status">{roleDescription(role)}</p>
            {memberIds.length
              ? memberIds.map((id) => {
                  const model = catalog.models.find((item) => item.id === id);
                  return model ? (
                    <ResourceMemberRow
                      key={model.id}
                      model={model}
                      inPool={true}
                      {...{ catalog, pool, busy, savePool, setModelEditor, removeModel }}
                    />
                  ) : (
                    <div className="resource-member" key={id}>
                      <span className="resource-warning">{t('模型已移除')}</span>
                      <button
                        className="text-button"
                        onClick={() =>
                          savePool({
                            members: pool!.members.filter((item) => item.modelEntryId !== id),
                            defaultModelEntryId:
                              pool!.defaultModelEntryId === id ? null : pool!.defaultModelEntryId,
                          })
                        }
                      >
                        {t('移出')}
                      </button>
                    </div>
                  );
                })
              : null}
            <ExistingPoolMemberRow
              {...{
                catalog,
                onChange,
                role,
                addModelId,
                setAddModelId,
                busy,
                pool,
                memberIds,
                savePool,
              }}
            />
            <NewModelConnectionRow
              {...{
                catalog,
                role,
                onChange,
                enabled,
                setApiEditor,
                setModelEditor,
                addApiId,
                setAddApiId,
                busy,
              }}
            />
            {(memberIds.length > 1 || pool?.strategy === 'RANDOM') && (
              <label className="resource-pool-policy">
                {t('分配')}
                <select
                  aria-label={t('模型分配方式')}
                  disabled={busy}
                  value={pool?.strategy ?? 'FIXED'}
                  onChange={(e) => savePool({ strategy: e.target.value as 'FIXED' | 'RANDOM' })}
                >
                  <option value="FIXED">{t('默认模型')}</option>
                  <option value="RANDOM">{t('新工作随机')}</option>
                </select>
              </label>
            )}
          </div>
        )}
        <details className="resource-run-settings">
          <summary>{t('运行设置')}</summary>
          <StrategyPicker {...{ catalog, savePreferences, busy }} />
          <ResourcePreferencesPanel
            {...{ loadMemoryProjects, catalog, onChange, memoryProjects, busy, savePreferences }}
          />
        </details>
      </>
    </>
  );
}
