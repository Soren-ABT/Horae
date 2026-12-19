import { useEffect, useState } from 'react';
import { t } from '../../i18n.js';
import {
  SettingsPage,
  SettingsSection,
  SettingsCard,
  SettingsRow,
  Switch,
} from '../../ui/index.js';
import {
  GlobalMemoryText,
  MEMORY_TEXT_LIMIT,
  MEMORY_ITEM_LIMIT,
  type GlobalMemoryView,
  type GlobalMemoryCommand,
  type MemoryPreference,
  type MemorySuggestion,
} from '../../../../../../packages/contracts/src/global-memory.js';
import './global-memory.css';

const categories = {
  communication: '交流风格',
  work: '工作习惯',
  background: '个人背景',
  tools: '工具偏好',
};
const domains = { all: '所有模式', coding: '编程', research: '科研', general: '通用' };
type Draft = MemoryPreference & { id?: string; origin: 'manual' | 'suggestion'; original?: string };
const blank: Draft = { category: 'communication', domain: 'all', text: '', origin: 'manual' };

function useGlobalMemory(taskId: string | null) {
  const [view, setView] = useState<GlobalMemoryView | null>(null);
  const [suggestions, setSuggestions] = useState<MemorySuggestion[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const scope = taskId ? { taskId } : {};
  const request = async (command: GlobalMemoryCommand) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await window.horae.globalMemory(command);
      setView(next);
      setConfirm(null);
      if (command.action === 'suggest') setSuggestions(next.suggestions ?? []);
      else if (command.action === 'scope' || command.action === 'clear' || command.action === 'get')
        setSuggestions(null);
      else if (command.action === 'save') {
        setDraft(null);
        setSuggestions((prev) => {
          const remaining = prev?.filter(
            (x) => x.text !== command.preference.text && x.text !== draft?.original,
          );
          return remaining?.length ? remaining : null;
        });
      }
      if (command.action !== 'get' && command.action !== 'suggest')
        setNotice(
          next.profile.enabled
            ? t('已保存，从下一次主模型请求起生效。')
            : t('已保存，全局记忆当前关闭。'),
        );
      window.dispatchEvent(new Event('horae-memory-change'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('无法读取全局记忆。'));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    void window.horae.globalMemory({ action: 'get', ...scope }).then(
      (next) => {
        if (active) setView(next);
      },
      (e) => {
        if (active) setError(e instanceof Error ? e.message : t('无法读取全局记忆。'));
      },
    );
    return () => {
      active = false;
    };
  }, [taskId]);
  const profile = view?.profile;
  const revision = { ...scope, expectedRevision: profile?.revision ?? 0 };
  return {
    taskId,
    view,
    scope,
    revision,
    request,
    busy,
    error,
    notice,
    confirm,
    setConfirm,
    draft,
    setDraft,
    suggestions,
    setSuggestions,
  };
}
type Controller = ReturnType<typeof useGlobalMemory>;

function MemoryOptions({ controller }: { controller: Controller }) {
  const { view, busy, request, revision, notice } = controller;
  if (!view) return null;
  const { profile } = view;
  return (
    <SettingsSection title={t('使用范围')}>
      <SettingsCard>
        <SettingsRow
          label={t('启用全局记忆')}
          description={t('开启后，匹配的记忆会随对话发送给当前主模型或指挥者。不会单独调用模型。')}
          control={
            <Switch
              label={t('启用全局记忆')}
              checked={profile.enabled}
              disabled={busy}
              onChange={(enabled) => request({ action: 'enable', ...revision, enabled })}
            />
          }
        />
        {view.scope && (
          <SettingsRow
            label={t('在当前会话中使用')}
            description={t('关闭后不再加载或识别偏好。已有、导入和分支对话需单独开启。')}
            control={
              <Switch
                label={t('在当前会话中使用')}
                checked={!view.scope.paused}
                disabled={busy}
                onChange={(value) =>
                  request({
                    action: 'scope',
                    taskId: view.scope!.taskId,
                    expectedRevision: view.scope!.revision,
                    paused: !value,
                  })
                }
              />
            }
          />
        )}
      </SettingsCard>
      <p className="st-section-desc">
        {t(
          '每次最多带入 8 条、2 KiB，优先使用匹配当前模式和最近编辑的条目。个人经验、项目记忆和 Agent 指令各自管理。',
        )}
      </p>
      {notice && (
        <span role="status" className="gm-notice">
          {notice}
        </span>
      )}
    </SettingsSection>
  );
}

function MemoryCandidates({ controller }: { controller: Controller }) {
  const { taskId, busy, draft, setDraft, view, request, setConfirm, suggestions, setSuggestions } =
    controller;
  if (!view) return null;
  const { profile } = view;
  return (
    <>
      {' '}
      <div className="st-actions">
        <button
          className="st-button gm-primary"
          type="button"
          disabled={busy || !!draft || profile.items.length >= MEMORY_ITEM_LIMIT}
          onClick={() => {
            setDraft(blank);
            setConfirm(null);
          }}
        >
          {t('添加记忆')}
        </button>
        {taskId && (
          <button
            className="st-button"
            type="button"
            disabled={busy || !!draft || view.scope?.paused}
            onClick={() => request({ action: 'suggest', taskId })}
          >
            {t('从当前对话识别偏好')}
          </button>
        )}
      </div>
      <p className="st-section-desc">
        {taskId
          ? t('仅在点击识别时，本地检查首条问题和最近 32 条用户消息。候选需你确认才会保存。')
          : t('打开一个对话后，便可在这里识别你明确表达的长期偏好。')}
      </p>
      {suggestions && (
        <div className="gm-suggestions">
          {!suggestions.length && <span role="status">{t('未发现新的长期偏好。')}</span>}
          {suggestions.map((item, i) => (
            <div key={item.sequence + '-' + i} className="gm-item">
              <div>
                <small>
                  {item.sequence ? t('来自第 {n} 条消息', { n: item.sequence }) : t('来自首条问题')}
                </small>
                <p>{item.text}</p>
              </div>
              <button
                type="button"
                className="st-button"
                disabled={busy || !!draft}
                onClick={() =>
                  setDraft({
                    category: item.category,
                    domain: item.domain,
                    text: item.text,
                    origin: 'suggestion',
                    original: item.text,
                  })
                }
              >
                {t('确认前编辑')}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => setSuggestions(suggestions.filter((x) => x !== item))}
              >
                {t('忽略')}
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function MemoryEditor({ controller }: { controller: Controller }) {
  const { draft, setDraft, busy, request, revision } = controller;
  if (!draft) return null;
  return (
    <form
      className="gm-editor"
      onSubmit={(e) => {
        e.preventDefault();
        const { text, category, domain } = draft;
        if (!GlobalMemoryText.safeParse(text).success) return;
        void request({
          action: 'save',
          ...revision,
          ...(draft.id ? { id: draft.id } : {}),
          preference: { text, category, domain },
          origin: draft.origin,
        });
      }}
    >
      <div className="gm-options">
        <label>
          {t('记忆类型')}
          <select
            value={draft.category}
            onChange={(e) => setDraft({ ...draft, category: e.target.value as Draft['category'] })}
          >
            {Object.entries(categories).map(([id, label]) => (
              <option key={id} value={id}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('适用模式')}
          <select
            value={draft.domain}
            onChange={(e) => setDraft({ ...draft, domain: e.target.value as Draft['domain'] })}
          >
            {Object.entries(domains).map(([id, label]) => (
              <option key={id} value={id}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <textarea
        aria-label={t('记忆内容')}
        value={draft.text}
        autoFocus
        rows={3}
        maxLength={MEMORY_TEXT_LIMIT}
        placeholder={t('例如，论文讨论中请区分已验证的结果和研究设想。')}
        onChange={(e) => setDraft({ ...draft, text: e.target.value })}
      />
      <div className="gm-editor-foot">
        <span>
          {draft.text.trim() && !GlobalMemoryText.safeParse(draft.text).success
            ? t('请移除密钥、链接、路径、联系方式或换行。')
            : draft.text.length + ' / ' + MEMORY_TEXT_LIMIT}
        </span>
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={() => setDraft(null)}
        >
          {t('取消')}
        </button>
        <button
          type="submit"
          className="st-button gm-primary"
          disabled={busy || !GlobalMemoryText.safeParse(draft.text).success}
        >
          {t('确认保存')}
        </button>
      </div>
    </form>
  );
}

function SavedMemories({ controller }: { controller: Controller }) {
  const { view, busy, draft, setDraft, request, revision, confirm, setConfirm } = controller;
  if (!view) return null;
  const { profile } = view;
  return (
    <>
      {' '}
      <SettingsCard>
        {!profile.items.length && (
          <p className="gm-empty">{t('还没有记忆。可以先添加常用语言、研究方向或工作习惯。')}</p>
        )}
        {profile.items.map((item) => (
          <div className="gm-item" key={item.id}>
            <div>
              <small>
                {[
                  t(categories[item.category]),
                  t(domains[item.domain]),
                  item.origin === 'manual' ? t('手动添加') : t('对话确认'),
                  item.updatedAt.slice(0, 10),
                ].join(' · ')}
              </small>
              <p>{item.text}</p>
            </div>
            <Switch
              label={t('使用记忆 {text}', { text: item.text })}
              checked={item.enabled}
              disabled={busy || !!draft}
              onChange={(enabled) =>
                request({ action: 'toggle', ...revision, id: item.id, enabled })
              }
            />
            {confirm === item.id ? (
              <>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => setConfirm(null)}
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  className="text-button gm-danger"
                  disabled={busy}
                  onClick={() => request({ action: 'remove', ...revision, id: item.id })}
                >
                  {t('确认删除')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || !!draft}
                  onClick={() => {
                    setDraft(item);
                    setConfirm(null);
                  }}
                >
                  {t('编辑')}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || !!draft}
                  onClick={() => setConfirm(item.id)}
                >
                  {t('删除')}
                </button>
              </>
            )}
          </div>
        ))}
      </SettingsCard>
      <p className="st-section-desc">
        {t('记忆保存在本机。停用或删除会影响后续请求，已发送的请求、历史回答与执行记录仍会保留。')}
      </p>
      {profile.items.length > 0 && (
        <div className="st-actions">
          {confirm === '*' ? (
            <>
              <button
                type="button"
                className="st-button"
                disabled={busy}
                onClick={() => setConfirm(null)}
              >
                {t('取消')}
              </button>
              <button
                type="button"
                className="st-button gm-danger"
                disabled={busy}
                onClick={() => request({ action: 'clear', ...revision })}
              >
                {t('确认清空并停用')}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="text-button gm-danger"
              disabled={busy || !!draft}
              onClick={() => setConfirm('*')}
            >
              {t('清空全局记忆')}
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function GlobalMemorySettings({ taskId }: { taskId: string | null }) {
  const controller = useGlobalMemory(taskId);
  const { view, error, request, busy, scope } = controller;
  const profile = view?.profile;
  const warning = error ? (
    <div className="gm-notice" role="alert">
      {error}
      <button
        type="button"
        className="st-button"
        disabled={busy}
        onClick={() => request({ action: 'get', ...scope })}
      >
        {t('重新读取')}
      </button>
    </div>
  ) : null;
  return (
    <SettingsPage
      title={t('全局记忆')}
      className="gm-page"
      description={t('在不同会话里沿用你确认的偏好。本次要求始终优先。')}
    >
      {warning}
      {!profile && !error && <p role="status">{t('读取中…')}</p>}
      {profile && (
        <>
          <MemoryOptions controller={controller} />
          <SettingsSection
            title={t('已保存的记忆 · {used}/{limit}', {
              used: profile.items.length,
              limit: MEMORY_ITEM_LIMIT,
            })}
          >
            <MemoryCandidates controller={controller} />
            <MemoryEditor controller={controller} />
            <SavedMemories controller={controller} />
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}
