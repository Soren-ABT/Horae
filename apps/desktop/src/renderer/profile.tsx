import { t } from './i18n.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icons.js';
import { visibleElement } from './ui/focus-surface.js';
import { focusMenuItem, menuOwnsKey, navigateMenu } from './ui/menu-navigation.js';
import { usePopupMenu } from './ui/popup-menu.js';
import {
  searchSettings,
  settingsGroups,
  settingsLabels,
  type SettingsEntry,
  type SettingsSection,
} from './features/settings/registry.js';
export { settingsLabels };
export type { SettingsSection };

function SettingsCategory({
  entry,
  selected,
  matched,
  query,
  onSelect,
}: {
  entry: SettingsEntry;
  selected: boolean;
  matched: string[] | undefined;
  query: string;
  onSelect: (section: SettingsSection) => void;
}) {
  const label = t(entry.label);
  const description = t(entry.description);
  const name = matched && label.toLocaleLowerCase();
  const terms =
    matched &&
    Array.from(new Set(matched.map((term) => t(term)))).filter(
      (term) => !name?.includes(term.toLocaleLowerCase()),
    );
  const hint = name?.includes(query) ? undefined : terms?.[0];
  const detail = terms?.length
    ? [
        description,
        ...terms.filter(
          (term) => !description.toLocaleLowerCase().includes(term.toLocaleLowerCase()),
        ),
      ].join(' · ')
    : description;
  return (
    <button
      className={selected ? 'selected' : ''}
      aria-current={selected ? 'page' : undefined}
      title={detail}
      aria-description={hint ? detail : undefined}
      onClick={() => onSelect(entry.id)}
    >
      <Icon name={entry.icon} size={16} />
      <span>
        {label}
        {hint && <small aria-hidden="true">{hint}</small>}
      </span>
    </button>
  );
}

export function SettingsNavigation({
  section,
  onSelect,
}: {
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLElement>(null);
  const previousSection = useRef(section);
  const categoriesId = useId();
  const normalized = query.trim().toLocaleLowerCase();
  const searching = normalized.length > 0;
  const hits = searchSettings(query);
  const matches = new Map(hits.map((hit) => [hit.id, hit.matched]));
  const groups = settingsGroups.map((group) => ({
    ...group,
    entries: searching ? group.entries.filter((entry) => matches.has(entry.id)) : group.entries,
  }));
  const count = groups.reduce((total, group) => total + group.entries.length, 0);
  const clear = () => {
    setQuery('');
    search.current?.focus();
  };
  useLayoutEffect(() => {
    if (visibleElement(search.current)) search.current.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const changed = previousSection.current !== section;
    const nav = list.current;
    if (!nav) return;
    const selected = nav.querySelector<HTMLElement>('[aria-current="page"]');
    // A shortcut or history entry can point outside the current filter.
    if (changed && searching && !selected) {
      setQuery('');
      return;
    }
    previousSection.current = section;
    if (searching && !changed) nav.scrollTop = 0;
    else {
      if (changed && nav.contains(nav.ownerDocument.activeElement)) {
        selected?.focus({ preventScroll: true });
      }
      const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
      selected?.scrollIntoView(nearest);
    }
  }, [query, searching, section]);
  return (
    <div
      className="settings-navigation"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !query || !menuOwnsKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) clear();
      }}
    >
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
            if (!menuOwnsKey(event) || !list.current || !count) return;
            if (event.key !== 'ArrowDown' && !(searching && event.key === 'Enter')) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            focusMenuItem(list.current, 'first');
            if (event.key === 'Enter' && hits[0]) onSelect(hits[0].id);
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
        </p>
      )}
      <nav
        ref={list}
        id={categoriesId}
        className="settings-category-list"
        aria-label={t('设置分类')}
        onKeyDown={(event) => {
          if (!menuOwnsKey(event)) return;
          if (
            event.key === 'ArrowUp' &&
            event.target === event.currentTarget.querySelector('button')
          ) {
            event.preventDefault();
            event.stopPropagation();
            search.current?.focus();
          } else navigateMenu(event);
        }}
      >
        {groups.map(
          (group) =>
            group.entries.length > 0 && (
              <section className="settings-nav-group" key={group.title} aria-label={t(group.title)}>
                <h3>{t(group.title)}</h3>
                {group.entries.map((entry) => (
                  <SettingsCategory
                    key={entry.id}
                    entry={entry}
                    selected={section === entry.id}
                    matched={matches.get(entry.id)}
                    query={normalized}
                    onSelect={onSelect}
                  />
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
export const PROFILE_KEY = 'horae.display-profile.v1';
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
  const [open, setOpen] = useState(false);
  const menu = usePopupMenu(open, () => setOpen(false));
  const menuId = useId();
  const choose = (section: SettingsSection) => {
    menu.dismiss();
    onOpen(section);
  };
  return (
    <div ref={menu.root} className={'profile-anchor' + (compact ? ' profile-compact' : '')}>
      <button
        ref={menu.trigger}
        className="profile-trigger"
        aria-label={t('个人与设置')}
        title={t('个人与设置')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onKeyDown={(event) => menu.onTriggerKeyDown(event, () => setOpen(true))}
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
          id={menuId}
          className="profile-popover"
          role="menu"
          aria-label={t('个人菜单')}
          onKeyDown={menu.onMenuKeyDown}
        >
          <button
            role="menuitem"
            tabIndex={-1}
            className="profile-person"
            onClick={() => choose('profile')}
          >
            <span className="profile-avatar">
              {name === '本地用户' ? 'H' : Array.from(name).slice(0, 2).join('')}
            </span>
            <span>
              <strong>{name === '本地用户' ? t('本地用户') : name}</strong>
              <small>{t('本地个人资料')}</small>
            </span>
          </button>
          <div className="profile-divider" />
          <button role="menuitem" tabIndex={-1} onClick={() => choose('usage')}>
            <Icon name="usage" />
            {t('使用情况')}
          </button>
          <button role="menuitem" tabIndex={-1} onClick={() => choose('presets')}>
            <Icon name="gear" />
            {t('设置')}
            <span className="profile-shortcut">Ctrl ,</span>
          </button>
          <button role="menuitem" tabIndex={-1} onClick={() => choose('profile')}>
            <Icon name="user" />
            {t('个人资料')}
          </button>
          <div className="profile-divider" />
          <button role="menuitem" tabIndex={-1} onClick={() => choose('about')}>
            <Icon name="info" />
            {t('关于 Horae')}
          </button>
          <button
            role="menuitem"
            tabIndex={-1}
            disabled={disabled}
            onClick={() => {
              menu.dismiss();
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
