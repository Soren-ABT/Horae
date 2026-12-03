import { SHORTCUT_GROUPS } from '../../shortcuts.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

export function ShortcutSettings() {
  return (
    <SettingsPage
      title="键盘快捷键"
      description="当前版本固定绑定；发送消息的按键可在「常规」中切换。"
    >
      {SHORTCUT_GROUPS.map((group) => (
        <SettingsSection key={group.title} title={group.title}>
          <SettingsCard>
            {group.items.map((item) => (
              <SettingsRow
                key={item.label}
                label={item.label}
                {...(item.note ? { description: item.note } : {})}
                control={<kbd className="st-kbd">{item.keys}</kbd>}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
    </SettingsPage>
  );
}
