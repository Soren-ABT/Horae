import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ConnectionSummary } from '../../../shared/types.js';
import { LearnMoreButton } from '../../design/learn-more-button.js';
import { Icon } from '../../icons.js';
import { navigateMenu } from '../../ui/menu-navigation.js';
import type { RunPresetVersion } from '../../../../../../packages/contracts/src/navigation.js';
import type {
  ModelResourceCatalog,
  ResourcePreferences,
  TaskResourceSnapshot,
} from '../../../../../../packages/contracts/src/model-resources.js';
import {
  PERMISSION_PRESETS,
  type PermissionPresetId,
  type SelectablePermissionPreset,
} from '../../../../../../packages/contracts/src/sandbox.js';
import { ResourceComposerOptions } from '../../resource-composer.js';
import { settingsLabels, type SettingsSection } from '../settings/registry.js';

export interface ComposerEntry {
  label: string;
  description: string;
  icon: 'folder' | 'paperclip' | 'compose' | 'shield' | 'reasoning';
  action: () => void;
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
  collaborationActive = false,
  onConfigureCollaboration,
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
}: {
  additions: ComposerEntry[];
  approvals: ComposerEntry[];
  connections: ConnectionSummary[];
  connectionKey?: string;
  model?: string;
  onSelectConnection?: (key: string) => void;
  onConfigureModel?: () => void;
  openSettings: (section: SettingsSection) => void;
  collaborationActive?: boolean;
  onConfigureCollaboration?: () => void;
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
  onResourcePreferences?: (patch: Partial<Omit<ResourcePreferences, 'revision'>>) => void;
  resourceDisabled?: boolean;
  taskResources?: TaskResourceSnapshot | null;
}) {
  const [open, setOpen] = useState<'add' | 'approval' | 'model' | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const id = useId();
  const selected = connections.find((c) => JSON.stringify([c.id, c.revision]) === connectionKey);
  const permissionEntry =
    permissionPreset && permissionPreset !== 'custom'
      ? PERMISSION_PRESETS.find((preset) => preset.id === permissionPreset)
      : undefined;
  const permissionLabel =
    permissionEntry?.label ?? (permissionPreset === 'custom' ? '自定义权限' : '权限');
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', outside);
    root.current?.querySelector<HTMLButtonElement>('[role="menu"] button:not(:disabled)')?.focus();
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const close = () => {
    setOpen(null);
    trigger.current?.focus();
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
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open === menu}
      aria-controls={open === menu ? id : undefined}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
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
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(null);
      }}
    >
      <div className="composer-options-left">
        {button('add', '添加上下文', <Icon name="plus" size={20} />, '添加文件等内容')}
        {button(
          'approval',
          permissionLabel,
          <>
            <Icon name="badge-terminal" size={17} />
            <span>{permissionLabel}</span>
          </>,
          '更改权限',
        )}
      </div>
      {button(
        'model',
        '模型与协作模式',
        <>
          <span className="composer-selected-model">{model ?? selected?.model ?? '选择模型'}</span>
          {(clusterActive || collaborationActive) && (
            <span className="composer-collaboration">
              {clusterActive === 'ULTRA'
                ? 'Ultra'
                : clusterActive === 'DELEGATED'
                  ? '旧协作'
                  : collaborationActive
                    ? '额外审阅'
                    : '单执行者'}
            </span>
          )}
          <Icon name="chevron-down" size={12} />
        </>,
        '模型与协作模式',
      )}
      {open && (
        <div
          id={id}
          className={`composer-popover composer-popover-${open}`}
          role="menu"
          aria-label={
            open === 'add' ? '添加' : open === 'approval' ? '权限与审批' : '模型与协作模式'
          }
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else navigateMenu(event);
          }}
        >
          {open === 'model' ? (
            <>
              {resources ? (
                <ResourceComposerOptions
                  catalog={resources}
                  disabled={resourceDisabled ?? false}
                  onChange={(patch) => act(() => onResourcePreferences?.(patch))}
                />
              ) : (
                <>
                  <div className="composer-menu-caption">{model ? '当前任务模型' : '选择模型'}</div>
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
                                SINGLE: '单执行者',
                                PAIRED: '额外审阅',
                                DELEGATED: '旧协作',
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
                      <span>查看配置与交接</span>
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
                    <p className="composer-menu-note">先添加你的模型 API 连接。</p>
                  )}
                </>
              )}
              {taskResources && (
                <>
                  <div className="composer-menu-divider" />
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked
                    onClick={() =>
                      act(
                        taskResources.preferences.strategy === 'ULTRA'
                          ? (onConfigureCluster ?? (() => {}))
                          : (onConfigureModel ?? (() => {})),
                      )
                    }
                  >
                    <Icon
                      name={taskResources.preferences.strategy === 'ULTRA' ? 'cluster' : 'compose'}
                    />
                    <strong>
                      {taskResources.preferences.strategy === 'ULTRA' ? 'Ultra' : '单执行者'}
                    </strong>
                    <span>查看当前任务</span>
                    <span className="composer-menu-check">✓</span>
                  </button>
                  <div className="composer-menu-note">
                    额外审阅{taskResources.preferences.extraReview ? '已开启' : '未开启'} ·
                    本任务配置已保存
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => act(onConfigureModel ?? (() => {}))}
                  >
                    <strong>切换执行方式</strong>
                    <span>在当前会话接续单执行者或 Ultra</span>
                  </button>
                </>
              )}
              {(['models', 'presets'] as const).map((section) => (
                <button
                  key={section}
                  type="button"
                  role="menuitem"
                  onClick={() => act(() => openSettings(section))}
                >
                  <Icon name="settings" />
                  <strong>{settingsLabels[section]}</strong>
                </button>
              ))}
              {!resources && !taskResources && (
                <>
                  <div className="composer-menu-divider" />
                  <div className="composer-menu-caption">执行方式</div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={!clusterActive}
                    disabled={Boolean(clusterActive && !onConfigureCluster)}
                    onClick={() =>
                      clusterActive && onConfigureCluster
                        ? act(onConfigureCluster)
                        : collaborationActive && onConfigureCollaboration
                          ? act(onConfigureCollaboration)
                          : close()
                    }
                  >
                    <Icon name="compose" />
                    <strong>单执行者</strong>
                    <span>
                      {clusterActive
                        ? '打开集群配置以停用'
                        : collaborationActive
                          ? '打开协作配置以停用'
                          : '连续推进当前任务'}
                    </span>
                    <span className="composer-menu-check">{!clusterActive ? '✓' : ''}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={collaborationActive}
                    disabled={!onConfigureCollaboration}
                    onClick={() => onConfigureCollaboration && act(onConfigureCollaboration)}
                  >
                    <Icon name="cluster" />
                    <strong>额外审阅</strong>
                    <span>{onConfigureCollaboration ? '定向审阅与修订' : '建立任务后配置'}</span>
                    <span className="composer-menu-check">{collaborationActive ? '✓' : ''}</span>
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
                    <span>{ultraReady ? '持续主线与有限并行派发' : '真实执行验收中'}</span>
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
                    <span>应如何批准 Horae 操作?</span>
                    <LearnMoreButton
                      role="menuitem"
                      onClick={() => act(() => openSettings('general'))}
                    >
                      了解更多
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
                              ? 'hand'
                              : preset.id === 'auto'
                                ? 'badge-terminal'
                                : 'alert'
                          }
                        />
                      </span>
                      <span className="permission-menu-copy">
                        <strong>{preset.label}</strong>
                        <span>{preset.summary}</span>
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
              {open === 'add' &&
                additions.map((entry) => (
                  <button
                    type="button"
                    role="menuitem"
                    key={entry.label}
                    title={entry.description}
                    aria-description={entry.description}
                    onClick={() => act(entry.action)}
                  >
                    <Icon name={entry.icon} />
                    <strong>{entry.label}</strong>
                  </button>
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
