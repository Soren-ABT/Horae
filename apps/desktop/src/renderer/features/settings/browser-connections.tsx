import { t } from '../../i18n.js';
import type { BrowserConnection } from '../../../../../../packages/contracts/src/browser-workspace.js';
import { Icon } from '../../icons.js';
import { SettingsCard, SettingsPage, SettingsSection, Switch } from '../../ui/index.js';
import { useBrowserWorkspace } from '../../use-browser-workspace.js';
import './browser-settings.css';

const browsers = [
  { source: 'chrome', name: 'Google Chrome' },
  { source: 'edge', name: 'Microsoft Edge' },
] as const;

function connectionStatus(profiles: BrowserConnection[]) {
  const state = profiles[0];
  if (!state) return t('读取中…');
  if (state.unavailable) return state.unavailable;
  if (!state.enabled) return t('已停用');
  const live = profiles.filter((profile) => profile.connected);
  const tabs = live.reduce((sum, profile) => sum + profile.tabs.length, 0);
  if (live.length) return tabs ? t('已连接 · {count} 个标签', { count: tabs }) : t('已连接');
  if (profiles.some((profile) => !!profile.profile)) return t('连接断开');
  return state.bridgeConfigured ? t('等待扩展连接') : t('未连接');
}

export function BrowserConnectionsSettings() {
  const { view, error, act } = useBrowserWorkspace();
  const connections = browsers.map((browser) => {
    const profiles = view?.connections.filter((profile) => profile.source === browser.source) ?? [];
    const state = profiles[0];
    const known = profiles.some((profile) => !!profile.profile);
    return {
      ...browser,
      known,
      configured: known || !!state?.bridgeConfigured,
      available: !!state && !state.unavailable,
      enabled: state?.enabled === true,
      connected: profiles.some(
        (profile) => profile.connected && profile.enabled && !profile.unavailable,
      ),
      status: error && !state ? t('状态不可用') : connectionStatus(profiles),
    };
  });
  const allowed = connections.filter((connection) => connection.configured && connection.enabled);
  return (
    <SettingsPage
      title={t('电脑操控')}
      description={t('任务默认使用 Horae。共享标签页后，可在 Chrome 或 Edge 中继续。')}
      className="st-preferences st-settings-list browser-connection-settings"
    >
      {error && (
        <p className="browser-settings-error" role="alert">
          {error}
        </p>
      )}
      <SettingsSection title={t('允许连接的浏览器')}>
        <SettingsCard>
          {allowed.length ? (
            <ul className="browser-allowed-connections">
              {allowed.map(({ source, name }) => (
                <li key={source}>{name}</li>
              ))}
            </ul>
          ) : (
            <p className="browser-allowed-empty">
              {view ? t('暂无') : error ? t('无法读取') : t('读取中…')}
            </p>
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('浏览器扩展')}>
        <SettingsCard>
          <ul className="browser-connection-list">
            {connections.map(
              ({ source, name, known, configured, enabled, available, connected, status }) => (
                <li className="st-row" key={source}>
                  <div className="browser-connection-identity">
                    <span className="browser-connection-icon" aria-hidden="true">
                      <Icon name="computer" size={22} />
                    </span>
                    <div className="st-row-copy">
                      <span className="st-row-label">{name}</span>
                      <span className="browser-connection-status" data-connected={connected}>
                        {status}
                      </span>
                    </div>
                  </div>
                  <div className="st-row-control browser-controls">
                    <button
                      type="button"
                      className="st-button"
                      disabled={!available}
                      aria-label={t(known ? '管理 {name} 扩展' : '安装 {name} 扩展', { name })}
                      onClick={() =>
                        void act({
                          action: 'connect',
                          source,
                          operation: known ? 'manage' : 'setup',
                        })
                      }
                    >
                      {known ? t('管理') : t('安装')}
                    </button>
                    {(configured || (!!view && !enabled)) && (
                      <Switch
                        label={t('允许连接 {name}', { name })}
                        disabled={!available}
                        checked={enabled}
                        onChange={(allowed) =>
                          void act({
                            action: 'connect',
                            source,
                            operation: allowed ? 'enable' : 'disable',
                          })
                        }
                      />
                    )}
                  </div>
                </li>
              ),
            )}
          </ul>
        </SettingsCard>
        {allowed.some((connection) => connection.available) && (
          <p className="browser-settings-note">{t('在目标标签页用扩展选择「交给 Horae」。')}</p>
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
