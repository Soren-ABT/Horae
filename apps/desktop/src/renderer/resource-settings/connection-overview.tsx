import { useLayoutEffect, useRef, type FocusEvent } from 'react';
import { chatModels, directChatModel } from '../../../../../packages/contracts/src/chat-models.js';
import type { ModelResourceCatalog } from '../../../../../packages/contracts/src/model-resources.js';
import { Icon } from '../icons.js';
import { t } from '../i18n.js';
import { newChatIssue, resourceModelLabel } from '../resource-composer.js';
import { visibleElement } from '../ui/focus-surface.js';
import { connectionServices, type ConnectionService } from './connection-services.js';

// The editor temporarily replaces the entire list. Save its logical opener, not a detached node.
export function useConnectionListFocus(visible: boolean, revision: number) {
  const ref = useRef<HTMLElement>(null);
  const source = useRef<{ key: string; revision: number } | null>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const last = source.current;
    source.current = null;
    const panel = ref.current;
    if (!last || !panel || panel.ownerDocument.activeElement !== panel.ownerDocument.body) return;
    const summary = panel.querySelector<HTMLElement>('.connection-summary [role="status"]');
    const opener = [...panel.querySelectorAll<HTMLButtonElement>('button[data-open]:enabled')].find(
      (item) => item.dataset.open === last.key,
    );
    const target = (last.revision !== revision && summary) || opener || summary;
    if (visibleElement(target)) target.focus();
  }, [visible, revision]);
  return {
    ref,
    onFocusCapture(event: FocusEvent<HTMLElement>) {
      if (!visible) return;
      const key = event.target.dataset.open;
      source.current = key ? { key, revision } : null;
    },
  };
}

export function ConnectionStart({
  disabled,
  onSelect,
}: {
  disabled: boolean;
  onSelect: (service: ConnectionService) => void;
}) {
  return (
    <div className="connection-start">
      <p>
        {t('选择服务或添加自定义 API，再填写模型 ID。只配聊天 API 即可在本机做知识库全文检索。')}
      </p>
      <div role="group" aria-label={t('常用服务')}>
        {connectionServices
          .filter(({ endpoint }) => endpoint)
          .map((service) => (
            <button
              key={service.label}
              type="button"
              data-open={'service-' + service.label}
              aria-label={t(service.label)}
              aria-description={t(service.format)}
              disabled={disabled}
              onClick={() => onSelect(service)}
            >
              <strong>{t(service.label)}</strong>
              <span>{t(service.format)}</span>
              <Icon name="chevron" size={16} />
            </button>
          ))}
      </div>
    </div>
  );
}

export function chatDefaultSummary(catalog: ModelResourceCatalog) {
  const { preferences } = catalog;
  const ultra = preferences.strategy === 'ULTRA';
  const issue = newChatIssue(catalog);
  if (!catalog.models.length)
    return {
      title: t('已保存 API 连接'),
      detail: t('选择下方的“添加模型”，从服务读取模型列表或手动填写模型 ID。'),
    };
  if (issue) {
    if (ultra) return { title: issue, detail: t('在“模型角色池”中补齐 Ultra 配置。') };
    if (!chatModels(catalog).length)
      return {
        title: t('尚无可用的聊天模型'),
        detail: t('请检查连接和模型能力，聊天需要可用的文本回复模型。'),
      };
    return {
      title: preferences.pinnedModelEntryId ? issue : t('新会话还没有默认模型'),
      detail: t('在下方为新会话设置默认模型，也可以回到输入框选择。'),
    };
  }
  const implicit = !preferences.pinnedModelEntryId && directChatModel(catalog, preferences);
  const name = resourceModelLabel(catalog);
  return {
    title: ultra ? t('新会话使用 Ultra · {name}', { name }) : t('新会话使用 {name}', { name }),
    detail: implicit
      ? t('当前只有一个聊天模型。设为默认后，新增模型时仍会优先使用它。')
      : t('已有会话保留原配置，可在空闲时手动切换。'),
  };
}

export function ConnectionSummary({ catalog }: { catalog: ModelResourceCatalog }) {
  const { title, detail } = chatDefaultSummary(catalog);
  return (
    <div className="connection-summary">
      <p>
        {t('{connections} 个连接 · {models} 个模型', {
          connections: catalog.connections.length,
          models: catalog.models.length,
        })}
      </p>
      <div role="status" tabIndex={-1}>
        <Icon name="small-model" size={18} />
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
    </div>
  );
}
