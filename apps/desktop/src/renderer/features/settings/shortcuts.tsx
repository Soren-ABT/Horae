import { t } from '../../i18n.js';
import { SHORTCUT_GROUPS } from '../../shortcuts.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

export function ShortcutSettings() {
  return (
    <SettingsPage
      title={t('键盘快捷键')}
      description={t('可在「常规」里更改发送快捷键，其余按键固定。')}
    >
      {SHORTCUT_GROUPS.map((group) => (
        <SettingsSection key={group.title} title={t(group.title)}>
          <SettingsCard>
            {group.items.map((item) => (
              <SettingsRow
                key={item.label}
                label={t(item.label)}
                {...(item.note ? { description: t(item.note) } : {})}
                control={<kbd className="st-kbd">{item.keys}</kbd>}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
    </SettingsPage>
  );
}
