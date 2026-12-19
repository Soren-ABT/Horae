import { useSyncExternalStore } from 'react';
import { setInterfaceLanguage, t, useInterfaceLanguage } from '../../i18n.js';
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
  const language = useInterfaceLanguage();
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  return (
    <SettingsPage
      title={t('常规')}
      description={t('这里的更改会自动保存在这台设备上。')}
      className="st-preferences st-settings-list"
    >
      <SettingsSection title={t('执行权限')}>
        <SettingsCard>
          <SettingsRow
            label={t('新任务的权限预设')}
            htmlFor="default-permission-preset"
            description={
              preferences.defaultPermissionPreset === 'full'
                ? t('完全访问会跳过审批。')
                : t(
                    presetOptions.find(
                      (preset) => preset.value === preferences.defaultPermissionPreset,
                    )?.summary ?? '',
                  )
            }
            control={
              <Select
                id="default-permission-preset"
                label={t('新任务的权限预设')}
                value={preferences.defaultPermissionPreset}
                options={presetOptions.map((option) => ({ ...option, label: t(option.label) }))}
                onChange={(next) => setPreferences({ defaultPermissionPreset: next })}
              />
            }
          />
        </SettingsCard>
        <details className="st-permission-detail">
          <summary>{t('查看权限边界')}</summary>
          <p>
            {t(
              '只对新任务生效。Horae 在进程内检查路径和命令，不提供操作系统级隔离。完全访问会跳过审批。',
            )}
          </p>
        </details>
      </SettingsSection>
      <SettingsSection title={t('聊天')}>
        <SettingsCard>
          <SettingsRow
            label={t('恢复上次界面')}
            description={t('关闭后，每次启动都从新聊天开始。')}
            control={
              <Switch
                label={t('恢复上次界面')}
                checked={preferences.restoreLastView}
                onChange={(next) => setPreferences({ restoreLastView: next })}
              />
            }
          />
          <SettingsRow
            label={t('默认工作模式')}
            control={
              <Segmented
                label={t('默认工作模式')}
                value={preferences.defaultMode}
                options={modeOptions.map((option) => ({ ...option, label: t(option.label) }))}
                onChange={(next) => setPreferences({ defaultMode: next })}
              />
            }
          />
          <SettingsRow
            label={t('发送快捷键')}
            description={t('按 Shift+Enter 换行。')}
            control={
              <Segmented
                label={t('发送快捷键')}
                value={preferences.sendKey}
                options={sendOptions}
                onChange={(next) => setPreferences({ sendKey: next })}
              />
            }
          />
          <SettingsRow
            label={t('界面语言')}
            htmlFor="interface-language"
            control={
              <Select
                id="interface-language"
                label={t('界面语言')}
                value={language}
                options={[
                  { value: 'system', label: t('跟随系统') },
                  { value: 'zh-CN', label: '简体中文' },
                  { value: 'en-US', label: 'English' },
                ]}
                onChange={setInterfaceLanguage}
              />
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
