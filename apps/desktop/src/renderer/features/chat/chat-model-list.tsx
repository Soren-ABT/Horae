import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import type { chatModels } from '../../../../../../packages/contracts/src/chat-models.js';
import type { ModelResourceCatalog } from '../../../../../../packages/contracts/src/model-resources.js';
import { focusMenuItem, menuOwnsKey } from '../../ui/menu-navigation.js';
import { chatModelNames } from './chat-model-names.js';
import './chat-model-list.css';

type Choices = ReturnType<typeof chatModels>;
type Props = {
  catalog: ModelResourceCatalog;
  choices: Choices;
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  heading?: ReactNode;
  before?: ReactNode;
  other?: Choices;
  addLabel?: string;
};

function groups(choices: Choices, query: string, names: ReturnType<typeof chatModelNames>) {
  const byApi = new Map<string, Choices>();
  const terms = query.toLowerCase().trim().split(/\s+/);
  for (const item of choices) {
    const haystack = [
      item.model.label,
      item.model.model,
      names.providers.get(item.api.id),
      names.details.get(item.model.id),
    ]
      .join(' ')
      .toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    const group = byApi.get(item.api.id);
    if (group) group.push(item);
    else byApi.set(item.api.id, [item]);
  }
  return [...byApi.values()];
}

export function ChatModelList({
  catalog,
  choices,
  selected,
  disabled,
  onSelect,
  heading = t('选择模型'),
  before,
  other = [],
  addLabel,
}: Props) {
  const [query, setQuery] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const names = chatModelNames(catalog);
  const matches = groups(choices, query, names);
  const additions = groups(other, query, names);
  const results = [...matches, ...additions];
  const count = results.reduce((sum, group) => sum + group.length, 0);
  const tabStop = matches.some((group) => group.some(({ model }) => model.id === selected))
    ? selected
    : results[0]?.[0]?.model.id;
  const search = query.trim();
  useLayoutEffect(() => {
    const container = list.current;
    if (!container) return;
    const focused = container.ownerDocument.activeElement;
    if (focused && container.contains(focused)) {
      const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
      focused.scrollIntoView(nearest);
      return;
    }
    container.scrollTop = 0;
    const checked = container.querySelector<HTMLElement>('[aria-checked="true"]');
    if (
      checked &&
      !search &&
      checked.getBoundingClientRect().bottom > container.getBoundingClientRect().bottom
    ) {
      const nearest = { block: 'center', inline: 'nearest', container: 'nearest' } as const;
      checked.scrollIntoView(nearest);
    }
  }, [search, selected]);
  const section = (group: Choices, add = false) => {
    const api = group[0]!.api;
    const provider = names.providers.get(api.id) ?? api.label;
    return (
      <div key={(add ? 'add:' : 'pool:') + api.id} role="group" aria-label={provider}>
        <small className="chat-model-provider" title={provider}>
          {provider}
        </small>
        {group.map(({ model }) => (
          <button
            key={model.id}
            className="picker-item"
            type="button"
            tabIndex={model.id === tabStop ? 0 : -1}
            role={add ? 'menuitem' : 'menuitemradio'}
            aria-checked={add ? undefined : selected === model.id}
            aria-label={[
              add && addLabel,
              model.label,
              names.repeated.has(model.id) && names.details.get(model.id),
            ]
              .filter(Boolean)
              .join(' · ')}
            aria-description={provider}
            title={[...new Set([model.label, model.model, provider])].join(' · ')}
            disabled={disabled}
            onClick={() => onSelect(model.id)}
          >
            <b>{model.label}</b>
            {names.details.has(model.id) && <small>{names.details.get(model.id)}</small>}
            {add ? (
              <Icon name="plus" size={15} />
            ) : (
              selected === model.id && <Icon name="check" size={16} />
            )}
          </button>
        ))}
      </div>
    );
  };
  return (
    <div
      className="chat-model-directory"
      onKeyDown={(event) => {
        if (query && event.key === 'Escape' && menuOwnsKey(event)) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) {
            setQuery('');
            input.current?.focus({ preventScroll: true });
          }
        }
      }}
    >
      <div className="picker-heading">{heading}</div>
      {(choices.length + other.length > 7 || query) && (
        <input
          ref={input}
          type="search"
          aria-controls={id}
          aria-label={t('搜索聊天模型')}
          placeholder={t('搜索模型或 API')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (!menuOwnsKey(event)) return;
            if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            const panel = list.current;
            if (!panel || (event.key === 'Enter' && (!search || event.repeat))) return;
            const direct = panel.querySelector<HTMLButtonElement>('[role="menuitemradio"]:enabled');
            if (event.key === 'Enter' && count === 1 && direct) {
              direct.focus({ preventScroll: true });
              direct.click();
            } else focusMenuItem(panel, event.key === 'ArrowUp' ? 'last' : 'first');
          }}
        />
      )}
      {search && count > 1 && (
        <small className="picker-match-count" role="status">
          {t('匹配 {count} 个模型，按方向键选择', { count })}
        </small>
      )}
      <div className="picker-results" ref={list} id={id}>
        {!search && before}
        {matches.map((group) => section(group))}
        {!!additions.length && <div className="picker-add-caption">{addLabel}</div>}
        {additions.map((group) => section(group, true))}
        {!matches.length && !additions.length && (
          <p className="composer-menu-note">
            {search ? t('没有匹配的模型') : t('尚无可用的聊天模型')}
          </p>
        )}
      </div>
    </div>
  );
}
