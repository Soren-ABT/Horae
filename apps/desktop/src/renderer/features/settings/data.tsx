import { t } from '../../i18n.js';
import { useState } from 'react';
import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

export function DataSettings() {
  const [busy, setBusy] = useState(false);
  return (
    <SettingsPage title={t('数据管理')} description={t('导出本机设置，或把它恢复到默认状态。')}>
      <SettingsSection title={t('设置文件')}>
        <SettingsCard>
          <SettingsRow
            label={t('导出设置')}
            description={t('把当前设置写入用户数据目录的 settings-export.json，便于备份或迁移。')}
            control={
              <button
                type="button"
                className="st-button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const result = await window.horae.exportSettings();
                    toast({
                      title: t('已导出设置'),
                      description: result.path,
                      tone: 'success',
                      action: {
                        label: t('打开所在文件夹'),
                        run: () => void window.horae.openDataDirectory('userData'),
                      },
                      duration: 8000,
                    });
                  } catch (error) {
                    toast({
                      title: t('导出失败'),
                      description: error instanceof Error ? error.message : t('未知错误'),
                      tone: 'error',
                    });
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t('导出')}
              </button>
            }
          />
          <SettingsRow
            label={t('恢复默认设置')}
            description={t('清空所有本机设置（外观、通知、启动行为），界面会重新加载。')}
            control={
              <button
                type="button"
                className="st-button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const result = await window.horae.resetSettings();
                    // Mirrors live in this process, so the main process can only
                    // name them. Clear before reloading, or the old appearance,
                    // profile and panel widths simply come back.
                    for (const key of result.clearLocalKeys) {
                      try {
                        localStorage.removeItem(key);
                      } catch {
                        /* a full or disabled store must not block the reset */
                      }
                    }
                    toast({
                      title: t('已恢复默认设置'),
                      description: t('已清除 {count} 项本机偏好，界面即将重新加载。', {
                        count: result.clearLocalKeys.length,
                      }),
                      tone: 'success',
                    });
                    window.setTimeout(() => window.location.reload(), 600);
                  } catch (error) {
                    toast({
                      title: t('恢复失败'),
                      description: error instanceof Error ? error.message : t('未知错误'),
                      tone: 'error',
                    });
                    setBusy(false);
                  }
                }}
              >
                {t('恢复默认')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('本机数据')}>
        <SettingsCard>
          <SettingsRow
            label={t('打开用户数据目录')}
            description={t('设置文件、缓存与运行时数据都在这里。')}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('userData')}
              >
                {t('打开')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
