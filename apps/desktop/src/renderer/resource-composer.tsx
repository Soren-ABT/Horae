import { t } from './i18n.js';
import { useLayoutEffect, useRef, useState } from 'react';
import { ChatModelList } from './features/chat/chat-model-list.js';
import {
  ultraPinKeys,
  type UltraRole,
  type SaveResourcePreferencesInput,
} from '../../../../packages/contracts/src/model-resources.js';
import { chatModels, directChatModel } from '../../../../packages/contracts/src/chat-models.js';
import type {
  ModelResourceCatalog,
  ResourcePreferences,
} from '../../../../packages/contracts/src/model-resources.js';
import { Icon, type IconName } from './icons.js';

export function collaborationIcon(strategy: ResourcePreferences['strategy']): IconName {
  return strategy === 'ULTRA' ? 'cluster' : 'agent';
}

export function collaborationSelection(
  current: ResourcePreferences['strategy'],
  strategy: ResourcePreferences['strategy'],
) {
  return { strategy, ...(strategy !== current && { pinnedModelEntryId: null }) };
}

function poolChoices(catalog: ModelResourceCatalog, role: string) {
  const pool = catalog.pools.find((p) => p.role === role && p.enabled);
  const available = new Map(chatModels(catalog).map((choice) => [choice.model.id, choice]));
  return { pool, choices: pool?.members.flatMap((m) => available.get(m.modelEntryId) ?? []) ?? [] };
}
function rootSelection(catalog: ModelResourceCatalog) {
  const prefs = catalog.preferences;
  const { pool, choices } = poolChoices(
    catalog,
    prefs.strategy === 'ULTRA' ? 'COMMANDER' : prefs.executorPool,
  );
  const direct = directChatModel(catalog, prefs);
  const chosen =
    direct ??
    (prefs.pinnedModelEntryId
      ? choices.find(({ model }) => model.id === prefs.pinnedModelEntryId)?.model
      : (choices.find(({ model }) => model.id === pool?.defaultModelEntryId) ?? choices[0])?.model);
  return { pool, chosen };
}
export function newChatIssue(catalog: ModelResourceCatalog) {
  const ultra = catalog.preferences.strategy === 'ULTRA';
  if (!rootSelection(catalog).chosen) {
    if (catalog.preferences.pinnedModelEntryId)
      return ultra
        ? t('指定的指挥者不可用，请重新选择。')
        : t('指定的聊天模型不可用，请重新选择。');
    return ultra ? t('Ultra 需要一名可用的指挥者。') : t('请选择聊天模型或配置执行模型池。');
  }
  if (ultra) {
    for (const role of ['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const) {
      const { choices } = poolChoices(catalog, role);
      const pin = catalog.preferences[ultraPinKeys[role]];
      if (pin && !choices.some(({ model }) => model.id === pin))
        return t('指定的{role}不可用，请重新选择。', { role: roleLabel(role) });
      if (role === 'LARGE_EXECUTOR' && !choices.length)
        return t('Ultra 需要至少一个可用的大模型执行者。');
    }
  }
  return null;
}
export function resourceReady(catalog: ModelResourceCatalog) {
  return !newChatIssue(catalog);
}
export function chatModelLabel(
  catalog: ModelResourceCatalog,
  model: { label: string; apiConnectionId: string },
) {
  const { label, apiConnectionId } = model;
  const ambiguous = catalog.models.some(
    (other) =>
      other.enabled &&
      other.capabilities.structuredText &&
      other.apiConnectionId !== apiConnectionId &&
      other.label === label,
  );
  const source = ambiguous && catalog.connections.find((api) => api.id === apiConnectionId);
  return source ? label + ' · ' + source.label : label;
}
export function resourceModelLabel(catalog: ModelResourceCatalog) {
  const { pool, chosen } = rootSelection(catalog);
  if (chosen && pool?.strategy === 'RANDOM' && !catalog.preferences.pinnedModelEntryId)
    return (pool.role === 'COMMANDER' ? t('指挥者') : t('执行模型')) + ' · ' + t('随机分配');
  return chosen ? chatModelLabel(catalog, chosen) : t('选择模型');
}

export type ComposerPreferencePatch = Partial<
  Omit<SaveResourcePreferencesInput, 'expectedRevision'>
>;
type Page = 'overview' | 'chat' | UltraRole;
type Props = {
  catalog: ModelResourceCatalog;
  disabled?: boolean;
  initialView?: 'overview' | 'model';
  onChange: (patch: ComposerPreferencePatch) => Promise<boolean> | void;
  onClose?: () => void;
};

function roleLabel(role: UltraRole) {
  if (role === 'COMMANDER') return t('指挥者');
  return role === 'LARGE_EXECUTOR' ? t('大模型执行者') : t('小模型执行者');
}

function roleSummary(catalog: ModelResourceCatalog, role: UltraRole) {
  const { choices, pool } = poolChoices(catalog, role);
  const pin = catalog.preferences[ultraPinKeys[role]];
  const selected = choices.find(({ model }) => model.id === (pin ?? pool?.defaultModelEntryId));
  if (pin && !selected) return t('所选模型已不可用');
  if (!choices.length) return role === 'SMALL_EXECUTOR' ? t('可选') : t('选择模型');
  if (!pin && pool?.strategy === 'RANDOM') return t('随机分配');
  return chatModelLabel(catalog, (selected ?? choices[0]!).model);
}

function Overview({
  catalog,
  disabled,
  onChange,
  navigate,
}: Props & { navigate: (page: Page) => void }) {
  const prefs = catalog.preferences;
  const ultra = prefs.strategy === 'ULTRA';
  const issue = newChatIssue(catalog);
  const row = (page: Page, name: string, value: string) => (
    <button
      key={page}
      type="button"
      role="menuitem"
      className="picker-item picker-role"
      aria-label={name + ' · ' + value}
      title={name + ' · ' + value}
      onClick={() => navigate(page)}
    >
      <b>{name}</b>
      <small>{value}</small>
      <Icon name="chevron" size={14} />
    </button>
  );
  return (
    <>
      <div className="picker-modes" role="group" aria-label={t('协作方式')}>
        {(['SINGLE', 'ULTRA'] as const).map((strategy) => (
          <button
            key={strategy}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.strategy === strategy}
            disabled={disabled}
            onClick={() => {
              if (prefs.strategy !== strategy)
                void onChange(collaborationSelection(prefs.strategy, strategy));
            }}
          >
            <Icon name={collaborationIcon(strategy)} size={16} />
            {strategy === 'ULTRA' ? 'Ultra' : t('单执行者')}
          </button>
        ))}
      </div>
      {ultra ? (
        (['COMMANDER', 'LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const).map((role) =>
          row(role, roleLabel(role), roleSummary(catalog, role)),
        )
      ) : (
        <>
          {row('chat', t('聊天模型'), resourceModelLabel(catalog))}
          {(prefs.executorPool === 'SMALL_EXECUTOR' ||
            poolChoices(catalog, 'SMALL_EXECUTOR').choices.length > 0) && (
            <div role="group" aria-label={t('执行模型池')} className="picker-modes picker-pools">
              {(['LARGE_EXECUTOR', 'SMALL_EXECUTOR'] as const).map((executorPool) => (
                <button
                  type="button"
                  role="menuitemradio"
                  key={executorPool}
                  aria-checked={!prefs.pinnedModelEntryId && prefs.executorPool === executorPool}
                  disabled={disabled}
                  onClick={() => void onChange({ executorPool, pinnedModelEntryId: null })}
                >
                  {roleLabel(executorPool)}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <p className="picker-hint" role="status">
        {issue ?? t('这里的选择会保存为新会话默认设置。')}
      </p>
    </>
  );
}

export function ResourceComposerOptions({
  catalog,
  disabled = false,
  onChange,
  onClose,
  initialView = 'overview',
}: Props) {
  const ultra = catalog.preferences.strategy === 'ULTRA';
  const [page, setPage] = useState<Page>(
    initialView === 'overview' ? 'overview' : ultra ? 'COMMANDER' : 'chat',
  );
  const [returnToRoles, setReturnToRoles] = useState(initialView === 'overview');
  const root = useRef<HTMLDivElement>(null);
  const overview = page === 'overview' || (page === 'chat') === ultra;
  useLayoutEffect(() => {
    const panel = root.current;
    if (!panel) return;
    const input = panel.querySelector<HTMLInputElement>('input');
    const active = panel.querySelector<HTMLButtonElement>(
      'button[aria-checked="true"]:not(:disabled)',
    );
    (input ?? active ?? panel.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus({
      preventScroll: true,
    });
  }, [page, overview]);
  const navigate = (next: Page) => {
    setReturnToRoles(true);
    setPage(next);
  };
  return (
    <div
      className="picker-content"
      ref={root}
      onKeyDown={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          event.key === 'Escape' &&
          !overview &&
          returnToRoles
        ) {
          event.preventDefault();
          event.stopPropagation();
          setPage('overview');
        }
      }}
    >
      {overview ? (
        <Overview {...{ catalog, disabled, onChange, navigate }} />
      ) : (
        <ModelChoices
          {...{ catalog, disabled, onChange, page }}
          back={() => navigate('overview')}
          done={() => (returnToRoles ? setPage('overview') : onClose?.())}
        />
      )}
    </div>
  );
}

function ModelChoices({
  catalog,
  disabled = false,
  onChange,
  page,
  back,
  done,
}: Props & {
  page: Exclude<Page, 'overview'>;
  back: () => void;
  done: () => void;
}) {
  const { preferences } = catalog;
  const single = page === 'chat';
  const { pool, choices } = poolChoices(catalog, single ? preferences.executorPool : page);
  const all = chatModels(catalog);
  const key = single ? 'pinnedModelEntryId' : ultraPinKeys[page];
  const pin = preferences[key] ?? null;
  const ids = new Set(pool?.members.map((m) => m.modelEntryId));
  const full = ids.size >= 32;
  const other = single || full ? [] : all.filter(({ model }) => !ids.has(model.id));
  const showDefault = !!choices.length || !!pin;
  const fallback =
    choices.find(({ model }) => model.id === pool?.defaultModelEntryId) ?? choices[0];
  const select = async (id: string | null) => {
    if (disabled) return;
    if (id !== pin || (!single && id && !ids.has(id))) {
      const saved = await onChange({
        [key]: id,
        ...(!single &&
          id &&
          !ids.has(id) && { addToRole: { role: page, expectedCatalogRevision: catalog.revision } }),
      });
      if (saved === false) return;
    }
    done();
  };
  return (
    <>
      <ChatModelList
        choices={single ? all : choices}
        other={other}
        addLabel={single ? '' : t('加入{role}并使用', { role: roleLabel(page) })}
        selected={
          pin ?? (!choices.length && single ? (rootSelection(catalog).chosen?.id ?? null) : null)
        }
        disabled={disabled}
        onSelect={(id) => void select(id)}
        heading={
          <>
            {single ? t('选择模型') : page === 'COMMANDER' ? t('指定指挥者') : roleLabel(page)}
            <button
              className="picker-back"
              type="button"
              role="menuitem"
              aria-label={t('协作方式')}
              onClick={back}
            >
              {single ? t('单执行者') : 'Ultra'}
              <Icon name="chevron" size={13} />
            </button>
          </>
        }
        before={
          showDefault && (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!pin}
              className="picker-item picker-default"
              disabled={disabled}
              onClick={() => void select(null)}
            >
              <b>{fallback ? t('默认') : t('取消指定模型')}</b>
              {fallback && (
                <small>
                  {t('按池配置分配')} ·{' '}
                  {pool?.strategy === 'RANDOM'
                    ? t('随机分配')
                    : chatModelLabel(catalog, fallback.model)}
                </small>
              )}
              {!pin && <Icon name="check" size={16} />}
            </button>
          )
        }
      />
      {!single && full && (
        <p className="picker-hint">{t('角色已满，请先在模型角色池中移出模型。')}</p>
      )}
    </>
  );
}
