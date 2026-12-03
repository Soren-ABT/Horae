import type {
  ModelResourceCatalog,
  ResourcePreferences,
} from '../../../../packages/contracts/src/model-resources.js';
import { Icon } from './icons.js';

export function resourceReady(catalog: ModelResourceCatalog): boolean {
  const usable = (role: string) =>
    catalog.pools
      .find((pool) => pool.role === role && pool.enabled)
      ?.members.some((member) => {
        const model = catalog.models.find((item) => item.id === member.modelEntryId);
        const api = catalog.connections.find((item) => item.id === model?.apiConnectionId);
        return (
          model?.enabled && model.capabilities.structuredText && api?.enabled && api.hasCredential
        );
      }) ?? false;
  const rootRole =
    catalog.preferences.strategy === 'ULTRA' ? 'COMMANDER' : catalog.preferences.executorPool;
  if (!usable(rootRole)) return false;
  if (
    catalog.preferences.strategy === 'ULTRA' &&
    (!usable('COMMANDER') || !usable('LARGE_EXECUTOR'))
  )
    return false;
  const pinned = catalog.preferences.pinnedModelEntryId;
  if (pinned) {
    const pool = catalog.pools.find((item) => item.role === rootRole);
    const model = catalog.models.find((item) => item.id === pinned);
    const api = catalog.connections.find((item) => item.id === model?.apiConnectionId);
    if (
      !pool?.members.some((item) => item.modelEntryId === pinned) ||
      !model?.enabled ||
      !model.capabilities.structuredText ||
      !api?.enabled ||
      !api.hasCredential
    )
      return false;
  }
  return true;
}
export function resourceModelLabel(catalog: ModelResourceCatalog): string {
  const role =
    catalog.preferences.strategy === 'ULTRA' ? 'COMMANDER' : catalog.preferences.executorPool;
  const pool = catalog.pools.find((item) => item.role === role);
  if (pool?.strategy === 'RANDOM' && !catalog.preferences.pinnedModelEntryId)
    return `${role === 'COMMANDER' ? '指挥者' : '执行模型'} · 随机分配`;
  const id =
    catalog.preferences.pinnedModelEntryId ??
    pool?.defaultModelEntryId ??
    pool?.members[0]?.modelEntryId;
  return catalog.models.find((item) => item.id === id)?.label ?? '选择模型';
}
export function ResourceComposerOptions({
  catalog,
  disabled = false,
  onChange,
}: {
  catalog: ModelResourceCatalog;
  disabled?: boolean;
  onChange: (patch: Partial<Omit<ResourcePreferences, 'revision'>>) => void;
}) {
  const prefs = catalog.preferences;
  const ultra = prefs.strategy === 'ULTRA';
  const pool = catalog.pools.find(
    (item) => item.role === (ultra ? 'COMMANDER' : prefs.executorPool),
  );
  return (
    <>
      <div className="composer-menu-caption">执行方式</div>
      {(['SINGLE', 'ULTRA'] as const).map((strategy) => (
        <button
          key={strategy}
          type="button"
          role="menuitemradio"
          aria-checked={prefs.strategy === strategy}
          disabled={disabled}
          onClick={() =>
            onChange({
              strategy,
              ...(strategy !== prefs.strategy ? { pinnedModelEntryId: null } : {}),
            })
          }
        >
          <Icon name={strategy === 'ULTRA' ? 'cluster' : 'compose'} />
          <strong>{strategy === 'ULTRA' ? 'Ultra' : '单执行者'}</strong>
          <span className="composer-menu-check">{prefs.strategy === strategy ? '✓' : ''}</span>
        </button>
      ))}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={prefs.extraReview}
        disabled={disabled}
        onClick={() => onChange({ extraReview: !prefs.extraReview })}
      >
        <Icon name="shield" />
        <strong>额外审阅</strong>
        <span className="composer-menu-check">{prefs.extraReview ? '✓' : ''}</span>
      </button>
      {!ultra && (
        <>
          <div className="composer-menu-divider" />
          <div className="composer-menu-caption">执行模型池</div>
          {(['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const).map((executorPool) => (
            <button
              key={executorPool}
              type="button"
              role="menuitemradio"
              aria-checked={prefs.executorPool === executorPool}
              disabled={disabled}
              onClick={() => onChange({ executorPool, pinnedModelEntryId: null })}
            >
              <strong>{executorPool === 'LARGE_EXECUTOR' ? '大模型执行者' : '小模型执行者'}</strong>
              <span className="composer-menu-check">
                {prefs.executorPool === executorPool ? '✓' : ''}
              </span>
            </button>
          ))}
        </>
      )}
      <div className="composer-menu-divider" />
      <div className="composer-menu-caption">{ultra ? '指定指挥者' : '指定模型'}</div>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={!prefs.pinnedModelEntryId}
        disabled={disabled}
        onClick={() => onChange({ pinnedModelEntryId: null })}
      >
        <strong>按池配置分配</strong>
        <span className="composer-menu-check">{!prefs.pinnedModelEntryId ? '✓' : ''}</span>
      </button>
      {pool?.members.map((member) => {
        const model = catalog.models.find((item) => item.id === member.modelEntryId);
        if (!model) return null;
        const api = catalog.connections.find((item) => item.id === model.apiConnectionId);
        return (
          <button
            key={model.id}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.pinnedModelEntryId === model.id}
            disabled={
              disabled ||
              !model.enabled ||
              !model.capabilities.structuredText ||
              !api?.enabled ||
              !api.hasCredential
            }
            onClick={() => onChange({ pinnedModelEntryId: model.id })}
          >
            <strong>{model.label}</strong>
            <span>{api?.label}</span>
            <span className="composer-menu-check">
              {prefs.pinnedModelEntryId === model.id ? '✓' : ''}
            </span>
          </button>
        );
      })}
    </>
  );
}
