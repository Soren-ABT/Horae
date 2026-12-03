import { ResourceLimits } from './resource-limits.js';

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
            checked={catalog.preferences.extraReview}
            disabled={busy}
            onChange={(e) => savePreferences({ extraReview: e.target.checked })}
          />
          额外审阅
        </label>
        {catalog.preferences.extraReview && (
          <label>
            审阅轮数
            <select
              aria-label="审阅轮数"
              value={catalog.preferences.reviewRounds}
              disabled={busy}
              onChange={(e) => savePreferences({ reviewRounds: Number(e.target.value) })}
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((rounds) => (
                <option key={rounds} value={rounds}>
                  {rounds}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="inline-check">
          <input
            type="checkbox"
            checked={catalog.preferences.contextManagement ?? false}
            disabled={busy}
            onChange={(e) => savePreferences({ contextManagement: e.target.checked })}
          />
          按需管理上下文（使用上下文管理角色的 API，计入任务费用）
        </label>
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) loadMemoryProjects();
          }}
        >
          <summary>允许发现其他项目的记忆</summary>
          <p>
            新任务冻结此读取范围。取消选择立即停止跨项目读取；代码修改和执行仍使用当前任务权限。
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
          允许修改工作副本
        </label>
        <label>
          审批方式
          <select
            value={catalog.preferences.approvalMode}
            disabled={busy}
            onChange={(e) => savePreferences({ approvalMode: e.target.value as 'ASK' | 'AUTO' })}
          >
            <option value="ASK">请求批准</option>
            <option value="AUTO">帮我批准</option>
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
