import { useEffect, useRef, useState } from 'react';
import { SESSION_TITLE_LIMIT } from '../../../../packages/contracts/src/protocol-primitives.js';
import type {
  ConversationRecord,
  UpdateConversationInputSchema,
} from '../../../../packages/contracts/src/navigation.js';
import type { z } from 'zod';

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
  const [name, setName] = useState(conversation.title);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        !menu.current?.open ||
        document.querySelector(
          '[data-window-menu-open],[data-search-palette-open],[aria-modal="true"]',
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      menu.current.open = false;
      trigger.current?.focus();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, []);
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
        onToggle={(event) => {
          if (event.currentTarget.open)
            requestAnimationFrame(() =>
              menu.current
                ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
                ?.focus(),
            );
        }}
        onKeyDown={(event) => {
          if (event.key === 'Tab') {
            if (menu.current) menu.current.open = false;
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          if (menu.current && !menu.current.open) menu.current.open = true;
          const items = Array.from(
            menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
              [],
          );
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}
      >
        <summary ref={trigger} aria-label="当前聊天菜单" title="聊天选项">
          ···
        </summary>
        <div role="menu" aria-label="当前聊天操作">
          <p className="menu-conversation-title">{conversation.title}</p>
          <button
            role="menuitem"
            onClick={() => {
              dismiss();
              setName(conversation.title);
              setError('');
              setRenaming(true);
            }}
          >
            重命名
          </button>
          <button
            role="menuitem"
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
            {conversation.pinned ? '取消置顶' : '置顶'}
          </button>
          <button
            role="menuitem"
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
            {conversation.archived ? '取消归档' : '归档'}
          </button>
          <p>归档整理列表；运行中的任务继续执行。</p>
        </div>
      </details>
      {error && !renaming && (
        <p role="alert" className="conversation-action-error">
          {error}
        </p>
      )}
      {renaming && (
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
            aria-label="重命名聊天"
            onKeyDown={(event) => {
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
                  setError(failure instanceof Error ? failure.message : '保存失败'),
                );
            }}
          >
            <h2>重命名聊天</h2>
            <input
              autoFocus
              aria-label="聊天名称"
              maxLength={SESSION_TITLE_LIMIT}
              value={name}
              disabled={saving}
              onChange={(event) => setName(event.target.value)}
            />
            {error && <p role="alert">{error}</p>}
            <div className="project-dialog-actions">
              <button type="button" disabled={saving} onClick={closeRename}>
                取消
              </button>
              <button
                className="primary-button"
                type="submit"
                disabled={!name.trim() || busy || saving}
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
