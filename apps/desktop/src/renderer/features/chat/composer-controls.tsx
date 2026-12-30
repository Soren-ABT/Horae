import { t } from '../../i18n.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ConnectionSummary } from '../../../shared/types.js';
import { LearnMoreButton } from '../../design/learn-more-button.js';
import { Icon, type IconName } from '../../icons.js';
import { menuOwnsKey, navigateMenu } from '../../ui/menu-navigation.js';
import type { RunPresetVersion } from '../../../../../../packages/contracts/src/navigation.js';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../../../packages/contracts/src/model-resources.js';
import {
  PERMISSION_PRESETS,
  type PermissionPresetId,
  type SelectablePermissionPreset,
} from '../../../../../../packages/contracts/src/sandbox.js';
import { ResourceComposerOptions, type ComposerPreferencePatch } from '../../resource-composer.js';
import { TaskModelPicker, type ActiveTaskPicker } from './task-model-picker.js';
import { settingsIcons, settingsLabels, type SettingsSection } from '../../settings-registry.js';

export interface ComposerEntry {
  /** A local editor shortcut. The action is never sent to a model. */
  command?: string;
  label: string;
  description: string;
  icon: IconName;
  action: () => void;
  disabled?: boolean;
  dividerAfter?: boolean;
}

/** Menus only propose explicit UI actions; task authority remains in the kernel. */
export function ComposerControls({
  additions,
  connections,
  connectionKey,
  model,
  onSelectConnection,
  onConfigureModel,
  openSettings,
  presets,
  presetId,
  onSelectPreset,
  clusterActive,
  onConfigureCluster,
  ultraReady = false,
  permissionPreset,
  onPermissionPreset,
  resources,
  onResourcePreferences,
  resourceDisabled,
  taskResources,
  taskPicker,
  modelTriggerRef,
  modeTriggerRef,
}: {
  additions: ComposerEntry[];
  approvals: ComposerEntry[];
  connections: ConnectionSummary[];
  connectionKey?: string;
  model?: string;
  onSelectConnection?: (key: string) => void;
  onConfigureModel?: () => void;
  openSettings: (section: SettingsSection) => void;
  presets?: RunPresetVersion[];
  presetId?: string;
  onSelectPreset?: (preset: RunPresetVersion) => void;
  clusterActive?: 'DELEGATED' | 'ULTRA';
  onConfigureCluster?: () => void;
  ultraReady?: boolean;
  approvalMode?: 'ASK' | 'AUTO';
  onApprovalMode?: (mode: 'ASK' | 'AUTO') => void;
  /** The task's frozen preset; `custom` when the knobs match no preset. */
  permissionPreset?: PermissionPresetId;
  onPermissionPreset?: (preset: SelectablePermissionPreset) => void;
  permissionEnforcement?: 'full' | 'partial';
  resources?: ModelResourceCatalog | null;
  onResourcePreferences?: (patch: ComposerPreferencePatch) => Promise<boolean> | void;
  resourceDisabled?: boolean;
  taskResources?: TaskResourceSnapshot | null;
  modelTriggerRef?: React.Ref<HTMLButtonElement>;
  modeTriggerRef?: React.Ref<HTMLButtonElement>;
  taskPicker?: ActiveTaskPicker;
}) {
  const [open, setOpen] = useState<'add' | 'approval' | 'model' | 'mode' | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const selected = connections.find((c) => JSON.stringify([c.id, c.revision]) === connectionKey);
  const modelLabel = model ?? selected?.model ?? t('选择模型');
  const strategy =
    clusterActive === 'ULTRA' ? 'Ultra' : clusterActive === 'DELEGATED' ? t('旧协作') : '';
  const permissionEntry =
    permissionPreset && permissionPreset !== 'custom'
      ? PERMISSION_PRESETS.find((preset) => preset.id === permissionPreset)
      : undefined;
  const permissionLabel = permissionEntry
    ? t(permissionEntry.label)
    : permissionPreset === 'custom'
      ? t('自定义权限')
      : t('权限');
  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', outside);
    const menu = root.current?.querySelector('[role="menu"]');
    (
      menu?.querySelector<HTMLButtonElement>('.permission-menu-header button:enabled') ??
      menu?.querySelector<HTMLInputElement>('input[type="search"]') ??
      menu?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:not(:disabled)') ??
      menu?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    )?.focus({ preventScroll: true });
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const close = () => {
    setOpen(null);
    trigger.current?.focus({ preventScroll: true });
  };
  const act = (action: () => void) => {
    close();
    action();
  };
  const button = (
    menu: NonNullable<typeof open>,
    label: string,
    children: ReactNode,
    hint = label,
  ) => (
    <button
      type="button"
      className={`composer-option-trigger has-tip composer-option-${menu}${open === menu ? ' is-open' : ''}`}
      ref={menu === 'model' ? modelTriggerRef : menu === 'mode' ? modeTriggerRef : undefined}
      data-permission={menu === 'approval' ? permissionPreset : undefined}
      name={'composer-' + menu}
      aria-label={label}
      aria-description={hint !== label ? hint : undefined}
      aria-haspopup="menu"
      aria-expanded={open === menu}
      aria-controls={open === menu ? id : undefined}
      onKeyDown={(event) => {
        if (menuOwnsKey(event) && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          event.stopPropagation();
          trigger.current = event.currentTarget;
          setOpen(menu);
        }
      }}
      onClick={(event) => {
        trigger.current = event.currentTarget;
        setOpen((current) => (current === menu ? null : menu));
      }}
    >
      {children}
      <span className="composer-tip" role="tooltip" aria-hidden="true">
        {hint}
      </span>
    </button>
  );
  return (
    <div
      className="composer-options"
      ref={root}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(null);
      }}
    >
      <div className="composer-options-left">
        {button('add', t('添加上下文'), <Icon name="plus" size={20} />, t('添加文件等内容'))}
        {button(
          'approval',
          permissionLabel,
          <>
            <Icon
              name={
                permissionPreset === 'ask'
                  ? 'ask'
                  : permissionPreset === 'full'
                    ? 'full-access'
                    : 'badge-terminal'
              }
              size={17}
            />
            <span>{permissionLabel}</span>
          </>,
          t('更改权限 · {label}', { label: permissionLabel }),
        )}
      </div>
      <div className="composer-model-controls">
        {button(
          'model',
          t('模型与协作模式'),
          <>
            <Icon name="small-model" size={17} />
            <span className="composer-selected-model">{modelLabel}</span>
          </>,
          resources?.preferences.strategy === 'ULTRA'
            ? t('指挥者') + ' · ' + modelLabel
            : modelLabel,
        )}
        {resources || (taskResources && taskPicker) ? (
          button(
            'mode',
            t('协作方式'),
            <>
              {(resources ?? taskResources)?.preferences.strategy === 'ULTRA'
                ? 'Ultra'
                : t('单执行者')}
              <Icon name="chevron-down" size={12} />
            </>,
            t('协作方式'),
          )
        ) : strategy ? (
          <span className="composer-collaboration">{strategy}</span>
        ) : null}
      </div>
      {open && (
        <div
          id={id}
          className={`composer-popover composer-popover-${open === 'mode' ? 'model' : open}${(open === 'mode' || open === 'model') && (resources || taskPicker) ? ' composer-picker' : ''}`}
          role="menu"
          aria-label={
            open === 'add' ? t('添加') : open === 'approval' ? t('权限与审批') : t('模型与协作模式')
          }
          onKeyDown={(event) => {
            if (!menuOwnsKey(event)) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) close();
            } else if (!(event.target instanceof HTMLInputElement) || event.key === 'ArrowDown')
              navigateMenu(event);
          }}
        >
          {open === 'model' || open === 'mode' ? (
            <>
              {resources ? (
                <ResourceComposerOptions
                  key={open}
                  catalog={resources}
                  initialView={open === 'mode' ? 'overview' : 'model'}
                  disabled={resourceDisabled ?? false}
                  onChange={(patch) => onResourcePreferences?.(patch)}
                  onClose={close}
                />
              ) : taskPicker ? (
                <TaskModelPicker
                  key={open + taskResources?.preferences.strategy}
                  picker={taskPicker}
                  snapshot={taskResources}
                  mode={open === 'mode'}
                  close={close}
                />
              ) : (
                <>
                  <div className="composer-menu-caption">
                    {model ? t('当前任务模型') : t('选择模型')}
                  </div>
                  {presets ? (
                    presets
                      .filter((preset) => preset.collaboration.kind !== 'DELEGATED')
                      .map((preset) => (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={presetId === preset.id}
                          key={preset.id}
                          onClick={() => act(() => onSelectPreset?.(preset))}
                        >
                          <strong>{preset.primary.modelBinding.model}</strong>
                          <span>
                            {preset.name} ·{' '}
                            {
                              {
                                SINGLE: t('单执行者'),
                                PAIRED: t('单执行者'),
                                DELEGATED: t('旧协作'),
                                ULTRA: 'Ultra',
                              }[preset.collaboration.kind]
                            }
                          </span>
                          <span className="composer-menu-check">
                            {presetId === preset.id ? '✓' : ''}
                          </span>
                        </button>
                      ))
                  ) : model ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => act(onConfigureModel ?? (() => {}))}
                    >
                      <strong>{model}</strong>
                      <span>{t('查看配置与交接')}</span>
                      <span className="composer-menu-check">✓</span>
                    </button>
                  ) : (
                    connections.map((connection) => {
                      const key = JSON.stringify([connection.id, connection.revision]);
                      return (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={connectionKey === key}
                          key={key}
                          onClick={() => act(() => onSelectConnection?.(key))}
                        >
                          <strong>{connection.model}</strong>
                          <span>
                            {connection.label} · v{connection.revision}
                          </span>
                          <span className="composer-menu-check">
                            {connectionKey === key ? '✓' : ''}
                          </span>
                        </button>
                      );
                    })
                  )}
                  {!model && !connections.length && (
                    <p className="composer-menu-note">{t('先添加你的模型 API 连接。')}</p>
                  )}
                </>
              )}
              {taskResources && open !== 'mode' && (
                <TaskModelActions
                  taskResources={taskResources}
                  act={act}
                  configureModel={onConfigureModel}
                  configureCluster={onConfigureCluster}
                  compact={!!taskPicker}
                />
              )}
              <ModelSettingsLinks onOpen={(section) => act(() => openSettings(section))} />
              {!resources && !taskResources && (
                <>
                  <div className="composer-menu-divider" />
                  <div className="composer-menu-caption">{t('执行方式')}</div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!clusterActive}
                    disabled={Boolean(clusterActive && !onConfigureCluster)}
                    onClick={() =>
                      clusterActive && onConfigureCluster ? act(onConfigureCluster) : close()
                    }
                  >
                    <Icon name="agent" />
                    <strong>{t('单执行者')}</strong>
                    <span>{clusterActive ? t('打开集群配置以停用') : t('连续推进当前任务')}</span>
                    <span className="composer-menu-check">{!clusterActive ? '✓' : ''}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={clusterActive === 'ULTRA'}
                    disabled={!ultraReady || !onConfigureCluster}
                    onClick={() => onConfigureCluster && act(onConfigureCluster)}
                  >
                    <Icon name="cluster" />
                    <strong className="composer-ultra">Ultra</strong>
                    <span>{ultraReady ? t('持续主线与有限并行派发') : t('真实执行验收中')}</span>
                    <span className="composer-menu-check">
                      {clusterActive === 'ULTRA' ? '✓' : ''}
                    </span>
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              {open === 'approval' && (
                <>
                  <div className="permission-menu-header">
                    <span>{t('应如何批准 Horae 操作?')}</span>
                    <LearnMoreButton
                      role="menuitem"
                      onClick={() => act(() => openSettings('general'))}
                    >
                      {t('了解更多')}
                    </LearnMoreButton>
                  </div>
                  {PERMISSION_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={permissionPreset === preset.id}
                      className={`permission-menu-item permission-menu-${preset.id}`}
                      disabled={!onPermissionPreset}
                      onClick={() => onPermissionPreset && act(() => onPermissionPreset(preset.id))}
                    >
                      <span className="permission-menu-icon">
                        <Icon
                          name={
                            preset.id === 'ask'
                              ? 'ask'
                              : preset.id === 'auto'
                                ? 'badge-terminal'
                                : 'full-access'
                          }
                        />
                      </span>
                      <span className="permission-menu-copy">
                        <strong>{t(preset.label)}</strong>
                        <span>{t(preset.summary)}</span>
                      </span>
                      <span className="permission-menu-check">
                        {permissionPreset === preset.id ? (
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="m5 13 4 4L19 7" />
                          </svg>
                        ) : null}
                      </span>
                    </button>
                  ))}
                </>
              )}
              {open === 'add' && <ComposerAdditions additions={additions} act={act} />}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function TaskModelActions({
  taskResources,
  act,
  configureModel,
  configureCluster,
  compact,
}: {
  compact: boolean;
  taskResources: TaskResourceSnapshot;
  act: (action: () => void) => void;
  configureModel: (() => void) | undefined;
  configureCluster: (() => void) | undefined;
}) {
  const ultra = taskResources.preferences.strategy === 'ULTRA';
  return (
    <>
      <div className="composer-menu-divider" data-compact={compact} />
      {ultra && (
        <button
          type="button"
          role="menuitemradio"
          aria-checked
          onClick={() => configureCluster && act(configureCluster)}
        >
          <Icon name="cluster" />
          <strong>Ultra</strong>
          <span className="composer-menu-check">✓</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        disabled={!configureModel}
        onClick={() => configureModel && act(configureModel)}
      >
        <Icon name="roles" />
        <strong>{t('协作设置')}</strong>
        {!compact && <span>{ultra ? 'Ultra' : t('单执行者')}</span>}
      </button>
    </>
  );
}

function ModelSettingsLinks({ onOpen }: { onOpen: (section: SettingsSection) => void }) {
  return (
    <div className="picker-links">
      {(['models', 'presets'] as const).map((section) => (
        <button key={section} type="button" role="menuitem" onClick={() => onOpen(section)}>
          <Icon name={settingsIcons[section]} />
          <strong>{t(settingsLabels[section])}</strong>
        </button>
      ))}
    </div>
  );
}

function ComposerAdditions({
  additions,
  act,
}: {
  additions: ComposerEntry[];
  act: (action: () => void) => void;
}) {
  return (
    <>
      <div className="composer-menu-caption">{t('添加')}</div>
      {additions.map((entry) => (
        <button
          type="button"
          role="menuitem"
          key={entry.label}
          data-divider-after={entry.dividerAfter || undefined}
          disabled={entry.disabled}
          title={entry.description}
          aria-label={entry.label}
          aria-description={entry.description}
          onClick={() => act(entry.action)}
        >
          <Icon name={entry.icon} />
          <strong>{entry.label}</strong>
          <small>{entry.description}</small>
          {entry.command && <kbd aria-hidden="true">/{entry.command}</kbd>}
        </button>
      ))}
    </>
  );
}
