import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import type { chatModels } from '../../../../../../packages/contracts/src/chat-models.js';

type Choices = ReturnType<typeof chatModels>;
type Props = {
  choices: Choices;
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  heading?: ReactNode;
  before?: ReactNode;
  other?: Choices;
  addLabel?: string;
};

function groups(choices: Choices, query: string) {
  const byApi = new Map<string, Choices>();
  const terms = query.toLowerCase().trim().split(/\s+/);
  for (const item of choices) {
    const haystack = [item.model.label, item.model.model, item.api.label].join(' ').toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    const group = byApi.get(item.api.id);
    if (group) group.push(item);
    else byApi.set(item.api.id, [item]);
  }
  return [...byApi.values()];
}

export function ChatModelList({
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
  const matches = groups(choices, query);
  const additions = groups(other, query);
  const search = query.trim();
  useLayoutEffect(() => {
    const container = list.current;
    if (!container) return;
    container.scrollTop = 0;
    const checked = container.querySelector<HTMLElement>('[aria-checked="true"]');
    if (
      checked &&
      !search &&
      checked.getBoundingClientRect().bottom > container.getBoundingClientRect().bottom
    )
      container.scrollTop =
        checked.getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        container.clientHeight / 2;
  }, [search, selected]);
  const section = (group: Choices, add = false) => {
    const api = group[0]!.api;
    const labels = new Set<string>();
    const duplicates = new Set<string>();
    for (const { model } of group) {
      if (labels.has(model.label)) duplicates.add(model.label);
      labels.add(model.label);
    }
    return (
      <div key={(add ? 'add:' : 'pool:') + api.id} role="group" aria-label={api.label}>
        <small className="chat-model-provider">{api.label}</small>
        {group.map(({ model }) => (
          <button
            key={model.id}
            className="picker-item"
            type="button"
            role={add ? 'menuitem' : 'menuitemradio'}
            aria-checked={add ? undefined : selected === model.id}
            aria-label={[add && addLabel, model.label, duplicates.has(model.label) && model.model]
              .filter(Boolean)
              .join(' · ')}
            title={[...new Set([model.label, model.model, api.label])].join(' · ')}
            disabled={disabled}
            onClick={() => onSelect(model.id)}
          >
            <b>{model.label}</b>
            {model.label !== model.model && duplicates.has(model.label) && (
              <small>{model.model}</small>
            )}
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
    <div className="chat-model-directory">
      <div className="picker-heading">{heading}</div>
      {choices.length + other.length > 7 && (
        <input
          type="search"
          aria-label={t('搜索聊天模型')}
          placeholder={t('搜索模型或 API')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            const results =
              list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
            const first = results?.[event.key === 'ArrowUp' ? results.length - 1 : 0];
            if (event.key !== 'Enter') first?.focus();
            else if (search && !event.repeat) {
              if (first?.getAttribute('role') === 'menuitemradio') first.click();
              else first?.focus();
            }
          }}
        />
      )}
      <div className="picker-results" ref={list}>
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
