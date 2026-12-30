import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { t } from '../../i18n.js';
import { SHORTCUT_GROUPS } from '../../shortcuts.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';
import { menuOwnsKey } from '../../ui/menu-navigation.js';
import { Icon } from '../../icons.js';
import { getPreferences, subscribePreferences } from './preferences.js';
import './shortcuts.css';

const normalized = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s*\+\s*/g, '+')
    .trim();

function Keys({ value }: { value: string }) {
  return (
    <kbd aria-label={value}>
      {value.split('+').map((key, index) => (
        <span key={index} aria-hidden="true">
          {index > 0 && <span className="sr-only">+</span>}
          {key}
        </span>
      ))}
    </kbd>
  );
}

export function ShortcutSettings() {
  const [filter, setFilter] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  const send = preferences.sendKey === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter';
  const words = normalized(filter).split(/\s+/);
  const groups = SHORTCUT_GROUPS.map(({ title, items }) => ({
    title: t(title),
    items: items
      .map((item) => (item.label === '发送消息' ? { ...item, keys: send } : item))
      .filter(({ label, keys, alternative, note }) => {
        const text = normalized(
          [label, t(label), keys, alternative, title, t(title), note, note && t(note)].join(' '),
        );
        return words.every((word) => text.includes(word));
      }),
  })).filter((group) => group.items.length > 0);
  const count = groups.reduce((n, group) => n + group.items.length, 0);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (input.current?.closest('.settings-page')?.scrollTop) return;
      if (
        !active ||
        active === document.body ||
        (active.matches('.settings-search input') && !(active as HTMLInputElement).value)
      )
        input.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  function clear() {
    setFilter('');
    input.current?.focus();
  }
  return (
    <SettingsPage
      className="st-preferences shortcut-settings"
      title={t('键盘快捷键')}
      description={t('可在「常规」里更改发送快捷键，其余按键固定。')}
    >
      <div
        className="shortcut-filter"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !filter || !menuOwnsKey(event)) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) clear();
        }}
      >
        <Icon name="search" size={17} />
        <input
          ref={input}
          type="search"
          value={filter}
          maxLength={100}
          placeholder={t('按操作名称或按键筛选')}
          aria-label={t('查找快捷键')}
          onChange={(event) => setFilter(event.currentTarget.value)}
        />
        <span className="shortcut-count" role="status">
          <span className="sr-only">{t('找到 {count} 项快捷键', { count })}</span>
          <span aria-hidden="true">{count}</span>
        </span>
        {filter && (
          <button type="button" aria-label={t('清除快捷键筛选')} onClick={clear}>
            <Icon name="close" size={15} />
          </button>
        )}
      </div>
      {!count && <p className="shortcut-empty">{t('未找到匹配的快捷键')}</p>}
      {groups.map((group) => (
        <SettingsSection key={group.title} title={group.title}>
          <SettingsCard>
            {group.items.map((item) => (
              <SettingsRow
                key={item.label}
                label={t(item.label)}
                {...(item.note ? { description: t(item.note) } : {})}
                control={
                  <>
                    <Keys value={item.keys} />
                    {item.alternative && <Keys value={item.alternative} />}
                  </>
                }
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
    </SettingsPage>
  );
}
