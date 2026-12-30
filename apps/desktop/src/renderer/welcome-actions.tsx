import { useId } from 'react';
import { t } from './i18n.js';
import { Icon } from './icons.js';
import type { WorkMode } from './presentation.js';
import type { ComposerEntry } from './features/chat/composer-controls.js';
import type { AttachmentDraftController } from './attachments-ui.js';

export function WelcomeShortcuts({
  attachments,
  mode,
  plan,
  openTools,
  disabled,
  constraints,
  count,
  toggleConstraints,
}: {
  attachments: AttachmentDraftController;
  mode: WorkMode;
  plan: ComposerEntry;
  openTools: () => void;
  disabled: boolean;
  constraints: boolean;
  count: number;
  toggleConstraints: () => void;
}) {
  return (
    <div className="welcome-shortcuts" role="group" aria-label={t('准备任务')}>
      {mode !== 'research' && (
        <button
          type="button"
          disabled={disabled || attachments.pending}
          onClick={attachments.addFiles}
        >
          <Icon name="paperclip" size={16} />
          {t('本地文件')}
        </button>
      )}
      {mode === 'coding' ? (
        <button
          type="button"
          disabled={disabled || plan.disabled}
          onClick={plan.action}
          title={plan.description}
        >
          <Icon name="plan" size={16} />
          {t('先做计划')}
        </button>
      ) : (
        <button
          type="button"
          disabled={disabled || attachments.pending}
          onClick={() => attachments.setPickerOpen(true)}
        >
          <Icon name="library" size={16} />
          {t('引用资料')}
        </button>
      )}
      {mode === 'research' && (
        <button
          type="button"
          disabled={disabled}
          onClick={openTools}
          title={t('查看 arXiv 和 OpenAlex 服务')}
        >
          <Icon name="mcp" size={16} />
          {t('论文工具')}
        </button>
      )}
      <button
        type="button"
        disabled={disabled}
        aria-expanded={constraints}
        onClick={toggleConstraints}
      >
        <Icon name="target" size={16} />
        {count ? t('{count} 条硬约束', { count }) : t('设置约束')}
      </button>
    </div>
  );
}

export function WelcomeModelSetup({
  choose,
  needsRoles,
  hasConnections,
  onSetup,
  disabled,
}: {
  choose: boolean;
  needsRoles: boolean;
  hasConnections: boolean;
  onSetup: () => void;
  disabled: boolean;
}) {
  const hint = useId();
  const title = choose
    ? needsRoles
      ? t('配置 Ultra 协作模型')
      : t('选择聊天模型')
    : hasConnections
      ? t('为 API 添加模型')
      : t('接入模型 API');
  return (
    <div className="welcome-setup">
      <button
        className="welcome-connect"
        type="button"
        disabled={disabled}
        onClick={onSetup}
        aria-describedby={hint}
      >
        {title}
        <Icon name="arrow-right" size={15} />
      </button>
      <span id={hint}>{t('可以先写草稿，选好模型后再发送。')}</span>
    </div>
  );
}
