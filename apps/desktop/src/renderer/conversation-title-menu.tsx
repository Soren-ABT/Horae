import { t } from './i18n.js';
import { useLayoutEffect, useRef, useState } from 'react';
import { DialogLayer } from './ui/dialog-layer.js';
import {
  modes,
  setSummaryMode,
  summaryModeName,
  summaryModeHint,
  useSummaryMode,
} from './features/chat/summary-mode.js';
import { SESSION_TITLE_LIMIT } from '../../../../packages/contracts/src/protocol-primitives.js';
import type {
  ConversationRecord,
  UpdateConversationInputSchema,
} from '../../../../packages/contracts/src/navigation.js';
import type { z } from 'zod';
import { Icon } from './icons.js';
import {
  detailsMenuEvents,
  dismissDetailsMenu,
  focusMenuItem,
  menuOwnsKey,
} from './ui/menu-navigation.js';
import { useDialogFocus } from './ui/focus-surface.js';
import './conversation-title-menu.css';

type ConversationUpdate = z.infer<typeof UpdateConversationInputSchema>;
type ConversationTitleMenuProps = {
  conversation: ConversationRecord;
  busy: boolean;
  onUpdate: (value: ConversationUpdate) => Promise<void>;
};

/** The title menu organizes this conversation; closing or archiving never stops it. */
export function ConversationTitleMenu({
  conversation,
  busy,
  onUpdate,
}: ConversationTitleMenuProps) {
  const [renaming, setRenaming] = useState(false);
  const preference = 'horae.conversation.compact.' + conversation.taskId;
  const [compact, setCompact] = useCompactPreference(preference);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const { summaryMenu, setSummaryMenu, modeButton } = useMenuLevel(menu);
  const dismiss = () => {
    if (menu.current) dismissDetailsMenu(menu.current);
  };
  const closeRename = () => setRenaming(false);
  const save = async (input: ConversationUpdate) => {
    if (busy || saving) return;
    setSaving(true);
    setError('');
    try {
      await onUpdate(input);
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <details
        ref={menu}
        className="conversation-menu title-conversation-menu"
        data-compact={compact || undefined}
        onBlur={detailsMenuEvents.onBlur}
        onToggle={({ currentTarget }) => {
          if (!currentTarget.open) setSummaryMenu(false);
          else detailsMenuEvents.onToggle({ currentTarget });
        }}
        onKeyDown={(event) => {
          if (!menuOwnsKey(event)) return;
          const details = event.currentTarget;
          if (
            details.open &&
            summaryMenu &&
            (event.key === 'ArrowLeft' || event.key === 'Escape')
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) setSummaryMenu(false);
            return;
          }
          if (!details.open && (event.key === 'Home' || event.key === 'End')) {
            event.preventDefault();
            event.stopPropagation();
            details.open = true;
            focusMenuItem(details, event.key === 'End' ? 'last' : 'first');
          } else detailsMenuEvents.onKeyDown(event);
        }}
      >
        <summary aria-label={t('当前聊天菜单')} aria-haspopup="menu" title={t('聊天选项')}>
          <Icon name="chevron" size={14} />
        </summary>
        {summaryMenu ? (
          <SummaryModeMenu
            back={() => setSummaryMenu(false)}
            onSelect={(item) => {
              setSummaryMode(item);
              if (compact) {
                setCompact(false);
                try {
                  window.sessionStorage.removeItem(preference);
                } catch {
                  /* In-memory preference */
                }
              }
              dismiss();
            }}
          />
        ) : (
          <div role="menu" aria-label={t('当前聊天操作')}>
            <p className="menu-conversation-title">{conversation.title}</p>
            <button
              role="menuitem"
              type="button"
              tabIndex={-1}
              onClick={() => {
                dismiss();
                setError('');
                setRenaming(true);
              }}
            >
              <Icon name="edit" size={15} />
              {t('重命名')}
            </button>
            <button
              role="menuitem"
              type="button"
              tabIndex={-1}
              disabled={busy || saving}
              onClick={() => {
                dismiss();
                void save({
                  taskId: conversation.taskId,
                  expectedRevision: conversation.revision,
                  pinned: !conversation.pinned,
                }).catch((failure) => setError(String(failure)));
              }}
            >
              <Icon name="pin" size={15} />
              {conversation.pinned ? t('取消置顶') : t('置顶')}
            </button>
            <button
              ref={modeButton}
              type="button"
              className="summary-mode-open"
              tabIndex={-1}
              role="menuitem"
              aria-haspopup="menu"
              onClick={() => setSummaryMenu(true)}
              onKeyDown={(event) => {
                if (menuOwnsKey(event) && event.key === 'ArrowRight') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!event.repeat) setSummaryMenu(true);
                }
              }}
            >
              <Icon name="thinking" size={15} />
              {t('摘要显示方式')}
              <Icon name="chevron" size={13} />
            </button>
            <button
              className="conversation-compact"
              type="button"
              role="menuitemcheckbox"
              tabIndex={-1}
              aria-checked={compact}
              aria-describedby="conversation-compact-description"
              onClick={() => {
                setCompact(!compact);
                dismiss();
                try {
                  if (compact) window.sessionStorage.removeItem(preference);
                  else window.sessionStorage.setItem(preference, '1');
                } catch {
                  // Retain the choice for this view if session storage is unavailable.
                }
              }}
            >
              <Icon name="book-open" size={15} />
              {t('精简过程')}
              {compact && <Icon name="check" size={15} />}
            </button>
            <p id="conversation-compact-description">
              {t('隐藏已完成的工具记录和思考摘要，保留异常与待确认事项。')}
            </p>
            <button
              role="menuitem"
              type="button"
              tabIndex={-1}
              disabled={busy || saving}
              onClick={() => {
                dismiss();
                void save({
                  taskId: conversation.taskId,
                  expectedRevision: conversation.revision,
                  archived: !conversation.archived,
                }).catch((failure) => setError(String(failure)));
              }}
            >
              <Icon name="archive" size={15} />
              {conversation.archived ? t('取消归档') : t('归档')}
            </button>
            {!conversation.archived && <p>{t('归档后，任务仍会继续运行。')}</p>}
          </div>
        )}
      </details>
      {error && !renaming && (
        <p role="alert" className="conversation-action-error">
          {error}
        </p>
      )}
      {renaming && (
        <RenameConversation
          conversation={conversation}
          busy={busy}
          saving={saving}
          error={error}
          setError={setError}
          closeRename={closeRename}
          save={save}
        />
      )}
    </>
  );
}

function RenameConversation({
  conversation,
  busy,
  saving,
  error,
  setError,
  closeRename,
  save,
}: {
  conversation: ConversationRecord;
  busy: boolean;
  saving: boolean;
  error: string;
  setError: (value: string) => void;
  closeRename: () => void;
  save: (input: ConversationUpdate) => Promise<void>;
}) {
  const [name, setName] = useState(conversation.title);
  const dismiss = () => {
    if (!saving) closeRename();
  };
  const panel = useDialogFocus<HTMLFormElement>(true, dismiss);
  return (
    <DialogLayer className="dialog-backdrop" onDismiss={dismiss}>
      <form
        ref={panel}
        tabIndex={-1}
        className="project-dialog rename-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('重命名聊天')}
        onSubmit={(event) => {
          event.preventDefault();
          if (!name.trim() || busy || saving) return;
          void save({
            taskId: conversation.taskId,
            expectedRevision: conversation.revision,
            title: name.trim(),
          })
            .then(closeRename)
            .catch((failure) =>
              setError(failure instanceof Error ? failure.message : t('保存失败')),
            );
        }}
      >
        <h2>{t('重命名聊天')}</h2>
        <input
          data-initial-focus
          onFocus={(event) => event.currentTarget.select()}
          aria-label={t('聊天名称')}
          maxLength={SESSION_TITLE_LIMIT}
          value={name}
          disabled={saving}
          onChange={(event) => setName(event.target.value)}
        />
        {error && <p role="alert">{error}</p>}
        <div className="project-dialog-actions">
          <button type="button" disabled={saving} onClick={closeRename}>
            {t('取消')}
          </button>
          <button
            className="primary-button"
            type="submit"
            disabled={!name.trim() || busy || saving}
          >
            {t('保存')}
          </button>
        </div>
      </form>
    </DialogLayer>
  );
}
function useMenuLevel(menu: React.RefObject<HTMLDetailsElement | null>) {
  const [summaryMenu, setSummaryMenu] = useState(false);
  const modeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!menu.current?.open) return;
    if (summaryMenu) focusMenuItem(menu.current);
    else modeButton.current?.focus({ preventScroll: true });
  }, [summaryMenu]);

  return { summaryMenu, setSummaryMenu, modeButton };
}
function SummaryModeMenu({
  back,
  onSelect,
}: {
  back: () => void;
  onSelect: (mode: (typeof modes)[number]) => void;
}) {
  const mode = useSummaryMode();
  return (
    <div role="menu" aria-label={t('摘要显示方式')} className="summary-mode-menu">
      <button type="button" tabIndex={-1} role="menuitem" onClick={back}>
        <Icon name="arrow-left" size={15} />
        {t('摘要显示方式')}
      </button>
      {modes.map((item) => (
        <button
          key={item}
          type="button"
          tabIndex={-1}
          role="menuitemradio"
          aria-checked={mode === item}
          onClick={() => onSelect(item)}
        >
          <span>
            {summaryModeName(item)}
            <small>{summaryModeHint(item)}</small>
          </span>
          {mode === item && <Icon name="check" size={15} />}
        </button>
      ))}
    </div>
  );
}
function useCompactPreference(preference: string) {
  return useState(() => {
    try {
      return window.sessionStorage.getItem(preference) === '1';
    } catch {
      return false;
    }
  });
}
