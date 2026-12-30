import { useState } from 'react';
import { t } from './i18n.js';
import type { DesktopSnapshot } from '../shared/types.js';
import { PROFILE_KEY, type SettingsSection } from './profile.js';
import { AppearanceSettings } from './features/settings/appearance.js';
import { BrowserSettings } from './features/settings/browser-settings.js';
import { BrowserConnectionsSettings } from './features/settings/browser-connections.js';
import { GeneralSettings } from './features/settings/general.js';
import { AgentMdSettingsPage } from './features/settings/agent-md-settings.js';
import { NotificationSettings } from './features/settings/notifications.js';
import { StorageSettings } from './features/settings/storage.js';
import { ArchiveSettings } from './features/settings/archive.js';
import { ShortcutSettings } from './features/settings/shortcuts.js';
import { DataSettings } from './features/settings/data.js';
import { ImportSettings } from './features/settings/import.js';
import { UsageSettings } from './features/settings/usage.js';
import { AboutSettings } from './features/settings/about.js';
import { McpSettings } from './features/settings/mcp-settings.js';
import { SkillsSettings, type SkillTask } from './features/settings/skills-settings.js';
import { useIntegrationPreview } from './integration-preview.js';
export function PersonalSettings({
  section,
  name,
  onName,
  snapshot,
  activeTaskId,
  activeSkillTask,
  onOpenSamples,
}: {
  /**
   * `models` and `presets` are rendered by `ModelResourceSettings`/`RunPresetSettings`,
   * which need the resource catalog and the navigation snapshot. Excluding them here
   * means a missing branch is a compile error instead of a blank page.
   */
  section: Exclude<SettingsSection, 'models' | 'presets' | 'reasoning' | 'globalMemory'>;
  name: string;
  onName: (name: string) => void;
  snapshot: DesktopSnapshot | null;
  activeTaskId?: string | null;
  activeSkillTask?: SkillTask | null;
  onOpenSamples?: () => void;
}) {
  const [draft, setDraft] = useState(name),
    [notice, setNotice] = useState('');
  const preview = useIntegrationPreview();
  if (section === 'browser') return <BrowserSettings />;
  if (section === 'mcp')
    return (
      <McpSettings
        snapshot={snapshot}
        activeTaskId={activeTaskId ?? null}
        {...(preview?.pending &&
          'serverId' in preview.pending && {
            mcpScope: preview.pending,
            onMcpScopeHandled: preview.handled,
          })}
      />
    );
  if (section === 'skills')
    return (
      <SkillsSettings
        key={activeTaskId ? 'task-' + activeTaskId : 'profile'}
        snapshot={snapshot}
        taskId={activeTaskId ?? null}
        currentTask={activeSkillTask ?? null}
        {...(preview?.pending &&
          'card' in preview.pending && {
            skillPreview: preview.pending,
            onSkillPreviewHandled: preview.handled,
          })}
      />
    );
  if (section === 'browserConnections') return <BrowserConnectionsSettings />;
  if (section === 'general') return <GeneralSettings />;
  if (section === 'agentMd') return <AgentMdSettingsPage />;
  if (section === 'notifications') return <NotificationSettings />;
  if (section === 'storage') return <StorageSettings />;
  if (section === 'archive') return <ArchiveSettings />;
  if (section === 'shortcuts') return <ShortcutSettings />;
  if (section === 'data') return <DataSettings />;
  if (section === 'import') return <ImportSettings />;
  if (section === 'usage') return <UsageSettings snapshot={snapshot} />;
  if (section === 'about') return <AboutSettings {...(onOpenSamples ? { onOpenSamples } : {})} />;
  if (section === 'appearance') return <AppearanceSettings />;
  if (section === 'profile')
    return (
      <section className="personal-view">
        <h1>{t('个人资料')}</h1>
        <p className="lead">{t('名称和头像仅在这台设备上显示。')}</p>
        <form
          className="personal-settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            const value = draft.trim();
            if (!value) return;
            try {
              localStorage.setItem(PROFILE_KEY, JSON.stringify({ name: value }));
              onName(value);
              setNotice(t('个人资料已保存。'));
            } catch {
              setNotice(t('无法保存本地偏好，请检查应用存储权限。'));
            }
          }}
        >
          <div className="settings-value-row">
            <div className="settings-row-copy">
              <strong>{t('个人头像')}</strong>
              <p>{t('取显示名称的前两个字。')}</p>
            </div>
            <div className="personal-avatar profile-avatar">
              {!draft.trim() || draft.trim() === '本地用户'
                ? 'H'
                : Array.from(draft.trim()).slice(0, 2).join('')}
            </div>
          </div>
          <div className="settings-value-row">
            <div className="settings-row-copy">
              <label htmlFor="display-name">{t('显示名称')}</label>
              <p id="display-name-description">{t('最多 40 个字符，不会发送给模型。')}</p>
            </div>
            <input
              id="display-name"
              aria-describedby="display-name-description"
              value={draft}
              maxLength={40}
              required
              onChange={(e) => {
                setDraft(e.target.value);
                setNotice('');
              }}
            />
          </div>
          <div className="settings-form-actions">
            <span role="status">{notice}</span>
            <button className="primary-button" disabled={!draft.trim()}>
              {t('保存个人资料')}
            </button>
          </div>
        </form>
      </section>
    );
}
