import { Icon } from '../icons.js';
import { resourceRoles } from './resource-presentation.js';

import { type ModelResourceSettingsViewProps } from './model-resource-settings-view.js';
import { ResourcePreferencesPanel } from './resource-preferences-view.js';
import {
  NewModelConnectionRow,
  ExistingPoolMemberRow,
  ResourceMemberRow,
} from './resource-pool-rows.js';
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
              <Icon name={item.icon} size={29} />
              <strong>{item.label}</strong>
              <span>
                {`${catalog.pools.find((pool) => pool.role === item.id)?.members.length ?? 0} 个模型`}
              </span>
            </button>
          ))}
        </div>
        {role && (
          <div className="resource-editor">
            <div className="resource-editor-heading">
              <h2>{resourceRoles.find((item) => item.id === role)?.label}</h2>
              <button
                className="icon-button"
                aria-label="关闭角色配置"
                disabled={busy}
                onClick={() => setRole(null)}
              >
                ×
              </button>
            </div>
            {memberIds.length ? (
              memberIds.map((id) => {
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
                    <span className="resource-warning">模型已移除</span>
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
                      移出
                    </button>
                  </div>
                );
              })
            ) : (
              <p className="resource-empty">添加模型</p>
            )}
            <ExistingPoolMemberRow
              {...{ catalog, onChange, addModelId, setAddModelId, busy, pool, memberIds, savePool }}
            />
            <NewModelConnectionRow
              {...{
                catalog,
                onChange,
                enabled,
                setApiEditor,
                setModelEditor,
                addApiId,
                setAddApiId,
                busy,
              }}
            />
            {memberIds.length > 1 && (
              <label className="resource-pool-policy">
                分配
                <select
                  aria-label="模型分配方式"
                  value={pool?.strategy ?? 'FIXED'}
                  onChange={(e) => savePool({ strategy: e.target.value as 'FIXED' | 'RANDOM' })}
                >
                  <option value="FIXED">默认模型</option>
                  <option value="RANDOM">新工作随机</option>
                </select>
              </label>
            )}
          </div>
        )}
        <details className="resource-run-settings">
          <summary>运行设置</summary>
          <div className="resource-strategy">
            {(['SINGLE', 'ULTRA'] as const).map((strategy) => (
              <button
                key={strategy}
                aria-pressed={catalog.preferences.strategy === strategy}
                disabled={busy}
                onClick={() => savePreferences({ strategy })}
              >
                <Icon name={strategy === 'ULTRA' ? 'cluster' : 'compose'} />
                {strategy === 'ULTRA' ? 'Ultra' : '单执行者'}
              </button>
            ))}
          </div>
          <ResourcePreferencesPanel
            {...{ loadMemoryProjects, catalog, onChange, memoryProjects, busy, savePreferences }}
          />
        </details>
      </>
    </>
  );
}
