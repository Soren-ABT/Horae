import { t } from '../i18n.js';
import { ResourceLimits } from './resource-limits.js';
import { eligibleMembers } from './resource-presentation.js';

import { type ModelResourceSettingsViewProps } from './model-resource-settings-view.js';
export type ResourcePreferencesPanelProps = Pick<
  ModelResourceSettingsViewProps,
  'loadMemoryProjects' | 'catalog' | 'onChange' | 'memoryProjects' | 'busy' | 'savePreferences'
>;
export function ResourcePreferencesPanel({
  loadMemoryProjects,
  catalog,
  memoryProjects,
  busy,
  savePreferences,
}: ResourcePreferencesPanelProps) {
  return (
    <>
      <div className="resource-form">
        <label className="inline-check">
          <input
            type="checkbox"
            checked={catalog.preferences.contextManagement ?? false}
            disabled={busy}
            onChange={(e) => savePreferences({ contextManagement: e.target.checked })}
          />
          {t('按需调用上下文管理模型，计入任务调用次数')}
        </label>
        {catalog.preferences.contextManagement && !eligibleMembers(catalog, 'CONTEXT').length && (
          <small className="resource-status" role="status">
            {t('本地历史摘要仍会按需生成。如需额外调用模型，请先为上下文管理分配可用模型。')}
          </small>
        )}
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) loadMemoryProjects();
          }}
        >
          <summary>{t('允许发现其他项目的记忆')}</summary>
          <p>
            {t(
              '新任务冻结此读取范围。取消选择立即停止跨项目读取；代码修改和执行仍使用当前任务权限。',
            )}
          </p>
          {memoryProjects.map((p) => (
            <label className="inline-check" key={p.id}>
              <input
                type="checkbox"
                disabled={busy}
                checked={catalog.preferences.memoryProjectIds?.includes(p.id) ?? false}
                onChange={(e) =>
                  savePreferences({
                    memoryProjectIds: e.target.checked
                      ? [...new Set([...(catalog.preferences.memoryProjectIds ?? []), p.id])]
                      : (catalog.preferences.memoryProjectIds ?? []).filter((id) => id !== p.id),
                  })
                }
              />
              {p.name}
            </label>
          ))}
        </details>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={catalog.preferences.workspaceEdits}
            disabled={busy}
            onChange={(e) => savePreferences({ workspaceEdits: e.target.checked })}
          />
          {t('允许计划任务修改项目文件')}
        </label>
        <label>
          {t('审批方式')}
          <select
            value={catalog.preferences.approvalMode}
            disabled={busy}
            onChange={(e) => savePreferences({ approvalMode: e.target.value as 'ASK' | 'AUTO' })}
          >
            <option value="ASK">{t('请求批准')}</option>
            <option value="AUTO">{t('帮我批准')}</option>
          </select>
        </label>
        <ResourceLimits
          key={catalog.preferences.revision}
          preferences={catalog.preferences}
          disabled={busy}
          onSave={(limits) => savePreferences({ limits })}
        />
      </div>
    </>
  );
}
