import { t } from '../../i18n.js';
import type { SettingsSection } from '../../settings-registry.js';
import type { ComposerEntry } from './composer-controls.js';

export function composerIntegrations(open: (section: SettingsSection) => void): ComposerEntry[] {
  return [
    {
      command: 'skills',
      label: t('技能'),
      description: t('空格查找技能，回车查看全部'),
      icon: 'book-open',
      action: () => open('skills'),
    },
    {
      command: 'mcp',
      label: t('MCP 服务'),
      description: t('空格查找本对话授权，回车查看服务'),
      icon: 'mcp',
      action: () => open('mcp'),
    },
  ];
}
