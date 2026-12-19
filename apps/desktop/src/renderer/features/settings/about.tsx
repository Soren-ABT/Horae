import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import { modes } from '../../presentation.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

type AppInfo = { version: string; electron: string; chrome: string; node: string };
type UpdateAction = Parameters<typeof window.horae.desktopUpdate>[0];
type UpdateStatus = Awaited<ReturnType<typeof window.horae.desktopUpdate>>;

const updateText: Record<UpdateStatus['state'], string> = {
  UNAVAILABLE: '当前构建未配置签名更新通道',
  IDLE: '可检查此通道的发行版本',
  CHECKING: '正在验证发行清单',
  AVAILABLE: '可以下载',
  DOWNLOADING: '正在下载',
  DOWNLOADED: '已验证下载，等待安装',
  PREPARING: '正在收尾运行并备份资料',
  INSTALLING: '正在重启安装',
  INTERRUPTED: '上次安装中断，可重新检查更新',
  FAILED: '更新未完成',
};

const updateFailure: Record<string, string> = {
  UPDATE_CHECK_FAILED: '暂时无法验证此通道的发行清单。',
  UPDATE_DOWNLOAD_FAILED: '下载或文件验证未完成，可以重试。',
  UPDATE_SUPERSEDED: '已发布更新的版本，请重新检查。',
  UPDATE_INSTALL_PREPARATION_FAILED: '安装前备份或进程关闭失败，请重启 Horae 后重试。',
};

function UpdateSettings() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const poll = () =>
      void window.horae
        .desktopUpdate({ action: 'status' })
        .then((result) => {
          if (active) setStatus(result);
        })
        .catch(() => {});
    poll();
    const timer = setInterval(poll, 450);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  if (!status) return null;
  const issue = (action: UpdateAction) => {
    setError('');
    void window.horae
      .desktopUpdate(action)
      .then(setStatus)
      .catch(() => setError(t('更新操作未完成，请稍后重试。')));
  };
  const active = ['CHECKING', 'DOWNLOADING', 'PREPARING', 'INSTALLING'].includes(status.state);
  const offered =
    status.state === 'AVAILABLE'
      ? ({ action: 'download', text: t('下载') } as const)
      : status.state === 'DOWNLOADING'
        ? ({ action: 'cancel', text: t('取消下载') } as const)
        : status.state === 'DOWNLOADED'
          ? ({ action: 'install', text: t('备份并重启安装') } as const)
          : ({ action: 'check', text: t('检查更新') } as const);

  return (
    <SettingsSection title={t('应用更新')}>
      <SettingsCard>
        {status.state !== 'UNAVAILABLE' && (
          <SettingsRow
            label={t('发行通道')}
            control={
              <select
                className="st-button"
                aria-label={t('发行通道')}
                value={status.channel}
                disabled={active}
                onChange={(event) =>
                  issue({
                    action: 'channel',
                    channel: event.target.value === 'preview' ? 'preview' : 'stable',
                  })
                }
              >
                <option value="stable">{t('稳定版')}</option>
                <option value="preview">{t('预览版')}</option>
              </select>
            }
          />
        )}
        <SettingsRow
          label={status.version ? t('版本 {version}', { version: status.version }) : t('更新状态')}
          description={
            <span role="status">
              {error ||
                (status.failure &&
                  updateFailure[status.failure] &&
                  t(updateFailure[status.failure]!)) ||
                t(updateText[status.state])}
              {status.state === 'DOWNLOADING' && status.percent !== null
                ? ` ${Math.round(status.percent)}%`
                : ''}
            </span>
          }
          control={
            status.state === 'UNAVAILABLE' ? null : (
              <button
                type="button"
                className="st-button"
                disabled={active && offered.action !== 'cancel'}
                onClick={() => issue({ action: offered.action })}
              >
                {offered.text}
              </button>
            )
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}

export function AboutSettings({ onOpenSamples }: { onOpenSamples?: () => void }) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    let active = true;
    void window.horae
      .appInfo()
      .then((value) => {
        if (active) setInfo(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return (
    <SettingsPage title={t('关于')} description={t('为需要时间的工作，保留目标、进度与证据。')}>
      <SettingsSection title={t('应用')}>
        <SettingsCard>
          <SettingsRow
            label={t('版本')}
            control={<span className="st-value">{info?.version ?? t('读取中…')}</span>}
          />
          <SettingsRow
            label={t('运行时')}
            description={
              info
                ? 'Electron ' +
                  info.electron +
                  ' · Chromium ' +
                  info.chrome +
                  ' · Node ' +
                  info.node
                : t('读取中…')
            }
            control={null}
          />
          <SettingsRow
            label={t('工作模式')}
            description={modes.map((mode) => mode.title).join(' · ')}
            control={null}
          />
        </SettingsCard>
      </SettingsSection>
      <UpdateSettings />
      <SettingsSection title={t('数据与权限')}>
        <SettingsCard>
          <SettingsRow
            label={t('数据位置')}
            description={t('任务与资料保存在本地；模型使用你配置的 API 连接。')}
            control={null}
          />
          <SettingsRow
            label={t('授权模型')}
            description={t('普通回答直接显示。工作副本、资料访问与代码执行分别授权。')}
            control={null}
          />
        </SettingsCard>
      </SettingsSection>
      {onOpenSamples ? (
        <SettingsSection title={t('开发')}>
          <SettingsCard>
            <SettingsRow
              label={t('验证样例')}
              description={t('打开内置的样例任务与模型验证入口，仅用于开发检查。')}
              control={
                <button type="button" className="st-button" onClick={onOpenSamples}>
                  {t('打开')}
                </button>
              }
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </SettingsPage>
  );
}
