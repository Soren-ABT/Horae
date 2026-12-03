import { useSyncExternalStore } from 'react';
import {
  PERMISSION_PRESETS,
  type PermissionPresetId,
} from '../../../../../../packages/contracts/src/sandbox.js';
import {
  getPreferences,
  setPreferences,
  subscribePreferences,
  type SelectablePermissionPreset,
  type SendKey,
  type WorkMode,
} from './preferences.js';
import {
  Segmented,
  Select,
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  Switch,
} from '../../ui/index.js';

const modeOptions: { value: WorkMode; label: string }[] = [
  { value: 'coding', label: '编程' },
  { value: 'research', label: '研究' },
  { value: 'general', label: '通用' },
];

const sendOptions: { value: SendKey; label: string }[] = [
  { value: 'enter', label: 'Enter' },
  { value: 'ctrl-enter', label: 'Ctrl+Enter' },
];

/**
 * The four presets a person may choose.
 *
 * `custom` is deliberately absent: it is derived when a task's knobs match no
 * preset, and offering it as an option would let a user "select" a state that
 * means "no preset".
 */
const presetOptions = PERMISSION_PRESETS.filter(
  (preset): preset is (typeof PERMISSION_PRESETS)[number] & { id: SelectablePermissionPreset } =>
    (preset.id as PermissionPresetId) !== 'custom',
).map((preset) => ({ value: preset.id, label: preset.label, summary: preset.summary }));

export function GeneralSettings() {
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  return (
    <SettingsPage
      title="常规"
      description="这些偏好保存在此设备上。"
      className="st-preferences st-settings-list"
    >
      <SettingsSection title="执行权限">
        <SettingsCard>
          <SettingsRow
            label="新任务的权限预设"
            htmlFor="default-permission-preset"
            description={
              preferences.defaultPermissionPreset === 'full'
                ? '完全访问会跳过审批。'
                : presetOptions.find(
                    (preset) => preset.value === preferences.defaultPermissionPreset,
                  )?.summary
            }
            control={
              <Select
                id="default-permission-preset"
                label="新任务的权限预设"
                value={preferences.defaultPermissionPreset}
                options={presetOptions}
                onChange={(next) => setPreferences({ defaultPermissionPreset: next })}
              />
            }
          />
        </SettingsCard>
        <details className="st-permission-detail">
          <summary>查看权限边界</summary>
          <p>
            设置只适用于新建任务。Horae
            在进程内检查路径和命令，未提供操作系统级隔离。完全访问会跳过审批。
          </p>
        </details>
      </SettingsSection>
      <SettingsSection title="聊天">
        <SettingsCard>
          <SettingsRow
            label="恢复上次界面"
            description="关闭时，从新聊天开始。"
            control={
              <Switch
                label="恢复上次界面"
                checked={preferences.restoreLastView}
                onChange={(next) => setPreferences({ restoreLastView: next })}
              />
            }
          />
          <SettingsRow
            label="默认工作模式"
            control={
              <Segmented
                label="默认工作模式"
                value={preferences.defaultMode}
                options={modeOptions}
                onChange={(next) => setPreferences({ defaultMode: next })}
              />
            }
          />
          <SettingsRow
            label="发送快捷键"
            description="Shift+Enter 换行"
            control={
              <Segmented
                label="发送快捷键"
                value={preferences.sendKey}
                options={sendOptions}
                onChange={(next) => setPreferences({ sendKey: next })}
              />
            }
          />
          <SettingsRow label="界面语言" control={<span className="st-value">简体中文</span>} />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
