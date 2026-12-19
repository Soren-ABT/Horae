import { t } from './i18n.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { navigateMenu } from './ui/menu-navigation.js';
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
  const trigger = useRef<HTMLElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const { summaryMenu, setSummaryMenu, modeButton } = useMenuLevel(menu, trigger);
  const dismiss = () => {
    if (menu.current) menu.current.open = false;
    trigger.current?.focus();
  };
  const closeRename = () => {
    setRenaming(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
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
        onToggle={({ currentTarget }) => {
          if (!currentTarget.open) setSummaryMenu(false);
          if (currentTarget.open && !currentTarget.querySelector('[role="menu"] button:focus'))
            currentTarget
              .querySelector<HTMLButtonElement>('[role="menu"] button:not(:disabled)')
              ?.focus();
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          const details = event.currentTarget;
          if (details.open && summaryMenu && event.key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            setSummaryMenu(false);
            return;
          }
          if (event.key === 'Tab' && details.open) {
            dismiss();
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          if (!details.open || event.target === trigger.current) {
            event.preventDefault();
            event.stopPropagation();
            details.open = true;
            const items = details.querySelectorAll<HTMLButtonElement>(
              '[role="menu"] button:not(:disabled)',
            );
            const last = event.key === 'End' || event.key === 'ArrowUp';
            items[last ? items.length - 1 : 0]?.focus();
          } else navigateMenu(event);
        }}
      >
        <summary
          ref={trigger}
          aria-label={t('当前聊天菜单')}
          aria-haspopup="menu"
          title={t('聊天选项')}
        >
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
                if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  event.stopPropagation();
                  setSummaryMenu(true);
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
  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !saving) closeRename();
      }}
    >
      <form
        className="project-dialog rename-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('重命名聊天')}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!saving) closeRename();
          }
          if (event.key === 'Tab') {
            const elements = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>(
                'button:not(:disabled),input:not(:disabled)',
              ),
            );
            const first = elements[0],
              last = elements.at(-1);
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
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
          autoFocus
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
    </div>
  );
}
function useMenuLevel(
  menu: React.RefObject<HTMLDetailsElement | null>,
  trigger: React.RefObject<HTMLElement | null>,
) {
  const [summaryMenu, setSummaryMenu] = useState(false);
  const modeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!menu.current?.open) return;
    if (summaryMenu)
      menu.current.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    else modeButton.current?.focus();
  }, [summaryMenu]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        !menu.current?.open ||
        document.querySelector(
          '[data-window-menu-open],[data-search-palette-open],[aria-modal="true"]',
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (summaryMenu) {
        setSummaryMenu(false);
        return;
      }
      menu.current.open = false;
      trigger.current?.focus();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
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
