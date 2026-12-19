import { t } from '../i18n.js';
import { useState } from 'react';
import type { ResourcePreferences } from '../../../../../packages/contracts/src/model-resources.js';

export function ResourceLimits({
  preferences,
  disabled,
  onSave,
}: {
  preferences: ResourcePreferences;
  disabled: boolean;
  onSave: (limits: ResourcePreferences['limits']) => void;
}) {
  const [limits, setLimits] = useState(preferences.limits);
  return (
    <details>
      <summary>{t('运行上限')}</summary>
      <div className="form-columns">
        {(
          [
            ['maxCalls', t('调用次数'), 1, 1000000],
            ['maxSteps', t('主线轮次'), 1, 200],
            ['maxActive', t('并行调用'), 2, 4],
            ['maxScopes', t('工作包数量'), 1, 32],
            ['maxTurnsPerScope', t('每工作包轮次'), 1, 200],
          ] as const
        ).map(([key, label, min, max]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min={min}
              max={max}
              value={limits[key]}
              onChange={(e) => setLimits((old) => ({ ...old, [key]: Number(e.target.value) }))}
            />
          </label>
        ))}
      </div>
      <button
        type="button"
        className="text-button"
        disabled={disabled}
        onClick={() => onSave(limits)}
      >
        {t('保存上限')}
      </button>
    </details>
  );
}
