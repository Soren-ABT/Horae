import { t } from './i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import type { DesktopSnapshot } from '../shared/types.js';
import { Icon } from './icons.js';
import {
  searchSettings,
  settingsGroups,
  settingsLabels,
  type SettingsSection,
} from './features/settings/registry.js';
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

export { settingsLabels };
export type { SettingsSection };

export function SettingsNavigation({
  section,
  onSelect,
}: {
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const firstResult = useRef<HTMLButtonElement>(null);
  const categoriesId = useId();
  const searching = query.trim().length > 0;
  const hits = searchSettings(query);
  const hitIds = new Set(hits.map((hit) => hit.id));
  const groups = settingsGroups.map((group) => ({
    ...group,
    entries: searching ? group.entries.filter((entry) => hitIds.has(entry.id)) : group.entries,
  }));
  const count = groups.reduce((total, group) => total + group.entries.length, 0);
  const matchedTerms = Array.from(new Set(hits.flatMap((hit) => hit.matched))).slice(0, 6);
  const clear = () => {
    setQuery('');
    search.current?.focus();
  };
  useEffect(() => {
    search.current?.focus();
  }, []);
  useEffect(() => {
    const page = document.querySelector<HTMLElement>('.settings-page');
    if (page) page.scrollTop = 0;
  }, [section]);
  return (
    <div className="settings-navigation">
      <h2 className="settings-nav-heading">{t('设置')}</h2>
      <div className="settings-search">
        <Icon name="search" size={16} />
        <input
          ref={search}
          type="search"
          aria-label={t('搜索设置分类')}
          aria-controls={categoriesId}
          placeholder={t('搜索设置')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (searching && hits[0] && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              event.preventDefault();
              firstResult.current?.focus();
              if (event.key === 'Enter') onSelect(hits[0].id);
              return;
            }
            if (event.key !== 'Escape' || !query) return;
            event.preventDefault();
            event.stopPropagation();
            clear();
          }}
        />
        {query && (
          <button aria-label={t('清除设置搜索')} onClick={clear}>
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      {searching && count > 0 && (
        <p className="settings-search-hits" role="status">
          {t('找到 {count} 个分类', { count })}
          {matchedTerms.length > 0 && ' · ' + matchedTerms.map((term) => t(term)).join(' · ')}
        </p>
      )}
      <nav id={categoriesId} className="settings-category-list" aria-label={t('设置分类')}>
        {groups.map(
          (group) =>
            group.entries.length > 0 && (
              <section className="settings-nav-group" key={group.title} aria-label={t(group.title)}>
                <h3>{t(group.title)}</h3>
                {group.entries.map((entry) => (
                  <button
                    key={entry.id}
                    ref={entry.id === hits[0]?.id ? firstResult : undefined}
                    className={section === entry.id ? 'selected' : ''}
                    aria-current={section === entry.id ? 'page' : undefined}
                    title={t(entry.description)}
                    onClick={() => onSelect(entry.id)}
                  >
                    <Icon name={entry.icon} size={16} />
                    {t(settingsLabels[entry.id])}
                  </button>
                ))}
              </section>
            ),
        )}
        {count === 0 && (
          <div className="settings-search-empty" role="status">
            <p>{t('没有匹配的设置分类')}</p>
            <small>{t('试试“模型”“角色池”或“个人资料”。')}</small>
            <button className="text-button" onClick={clear}>
              {t('清除搜索')}
            </button>
          </div>
        )}
      </nav>
    </div>
  );
}
const PROFILE_KEY = 'horae.display-profile.v1';
export function loadDisplayName(): string {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? 'null');
    if (
      data &&
      typeof data === 'object' &&
      'name' in data &&
      typeof data.name === 'string' &&
      data.name.trim().length <= 40
    )
      return data.name.trim() || '本地用户';
  } catch {
    /* Display preferences never affect task authority. */
  }
  return '本地用户';
}
export function ProfileMenu({
  name,
  onOpen,
  onExit,
  disabled = false,
  compact = false,
}: {
  name: string;
  onOpen: (section: SettingsSection) => void;
  onExit: () => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false),
    root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !document.querySelector('[data-search-palette-open]')
      ) {
        e.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  const choose = (section: SettingsSection) => {
    setOpen(false);
    onOpen(section);
  };
  return (
    <div
      ref={root}
      className={'profile-anchor' + (compact ? ' profile-compact' : '')}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        className="profile-trigger"
        aria-label={t('个人与设置')}
        title={t('个人与设置')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="profile-avatar">
          {name === '本地用户' ? 'H' : Array.from(name).slice(0, 2).join('')}
        </span>
        {compact && (
          <span>
            {name === '本地用户' ? t('本地用户') : name}
            <small>{t('本地工作区')}</small>
          </span>
        )}
      </button>
      {open && (
        <div
          className="profile-popover"
          role="menu"
          aria-label={t('个人菜单')}
          onKeyDown={(e) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
            e.preventDefault();
            const items = Array.from(
              e.currentTarget.querySelectorAll<HTMLButtonElement>(
                '[role="menuitem"]:not(:disabled)',
              ),
            );
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? items.length - 1
                  : (current + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            items[next]?.focus();
          }}
        >
          <button role="menuitem" className="profile-person" onClick={() => choose('profile')}>
            <span className="profile-avatar">
              {name === '本地用户' ? 'H' : Array.from(name).slice(0, 2).join('')}
            </span>
            <span>
              <strong>{name === '本地用户' ? t('本地用户') : name}</strong>
              <small>{t('本地个人资料')}</small>
            </span>
          </button>
          <div className="profile-divider" />
          <button role="menuitem" onClick={() => choose('usage')}>
            <Icon name="usage" />
            {t('使用情况')}
          </button>
          <button role="menuitem" onClick={() => choose('presets')}>
            <Icon name="gear" />
            {t('设置')}
            <span className="profile-shortcut">Ctrl ,</span>
          </button>
          <button role="menuitem" onClick={() => choose('profile')}>
            <Icon name="user" />
            {t('个人资料')}
          </button>
          <div className="profile-divider" />
          <button role="menuitem" onClick={() => choose('about')}>
            <Icon name="info" />
            {t('关于 Horae')}
          </button>
          <button
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onExit();
            }}
          >
            <Icon name="power" />
            {t('停止后台并退出')}
          </button>
        </div>
      )}
    </div>
  );
}
import { McpSettings } from './features/settings/mcp-settings.js';
export function PersonalSettings({
  section,
  name,
  onName,
  snapshot,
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
  onOpenSamples?: () => void;
}) {
  const [draft, setDraft] = useState(name),
    [notice, setNotice] = useState('');
  if (section === 'browser') return <BrowserSettings />;
  if (section === 'mcp') return <McpSettings snapshot={snapshot} />;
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
