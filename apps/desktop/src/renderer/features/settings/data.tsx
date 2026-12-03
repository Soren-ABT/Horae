import { useState } from 'react';
import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

export function DataSettings() {
  const [busy, setBusy] = useState(false);
  return (
    <SettingsPage title="数据管理" description="导出本机设置，或把它恢复到默认状态。">
      <SettingsSection title="设置文件">
        <SettingsCard>
          <SettingsRow
            label="导出设置"
            description="把当前设置写入用户数据目录的 settings-export.json，便于备份或迁移。"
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
                      title: '已导出设置',
                      description: result.path,
                      tone: 'success',
                      action: {
                        label: '打开所在文件夹',
                        run: () => void window.horae.openDataDirectory('userData'),
                      },
                      duration: 8000,
                    });
                  } catch (error) {
                    toast({
                      title: '导出失败',
                      description: error instanceof Error ? error.message : '未知错误',
                      tone: 'error',
                    });
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                导出
              </button>
            }
          />
          <SettingsRow
            label="恢复默认设置"
            description="清空所有本机设置（外观、通知、启动行为），界面会重新加载。"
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
                      title: '已恢复默认设置',
                      description: `已清除 ${result.clearLocalKeys.length} 项本机偏好，界面即将重新加载。`,
                      tone: 'success',
                    });
                    window.setTimeout(() => window.location.reload(), 600);
                  } catch (error) {
                    toast({
                      title: '恢复失败',
                      description: error instanceof Error ? error.message : '未知错误',
                      tone: 'error',
                    });
                    setBusy(false);
                  }
                }}
              >
                恢复默认
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="本机数据">
        <SettingsCard>
          <SettingsRow
            label="打开用户数据目录"
            description="设置文件、缓存与运行时数据都在这里。"
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('userData')}
              >
                打开
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
