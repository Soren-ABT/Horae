import { t, locale } from './i18n.js';
import { useEffect, useId, useRef, type PointerEvent } from 'react';
import type {
  ConversationRecord,
  NavigationProject,
} from '../../../../packages/contracts/src/navigation.js';
import { Icon } from './icons.js';
import { relativeTime } from './relative-time.js';
import './conversation-hover.css';

export function useConversationPreview() {
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function close() {
    cancel();
    popup.current?.hidePopover();
  }
  function enterTitle(event: PointerEvent<HTMLButtonElement>) {
    cancel();
    if (event.pointerType === 'touch' || event.buttons) return;
    const source = event.currentTarget;
    timer.current = window.setTimeout(() => {
      if (
        source.matches(':hover') &&
        !source.closest('.conversation-row')?.querySelector('[role="menu"]:popover-open')
      )
        popup.current?.showPopover({ source });
    }, 450);
  }
  function leave() {
    cancel();
    // Leave a small gap to cross from the title to the anchored card.
    timer.current = window.setTimeout(close, 80);
  }
  return { popup, enterTitle, leave, cancel, close };
}

export function ConversationPreview({
  hover,
  conversation,
  project,
}: {
  hover: ReturnType<typeof useConversationPreview>;
  conversation: ConversationRecord;
  project: NavigationProject | undefined;
}) {
  const root = project?.roots.find((item) => item.id === project.primaryRootId);
  return (
    <div
      ref={hover.popup}
      popover="hint"
      role="tooltip"
      className="conversation-preview"
      onPointerEnter={hover.cancel}
      onPointerLeave={hover.leave}
    >
      <header>
        <strong>{conversation.title}</strong>
        <time
          dateTime={conversation.updatedAt}
          title={new Date(conversation.updatedAt).toLocaleString(locale())}
        >
          {relativeTime(conversation.updatedAt)}
        </time>
      </header>
      <div>
        <Icon name="folder" size={15} />
        <span>{project?.name ?? t('无项目')}</span>
      </div>
      {root && (
        <div>
          <Icon name="branch" size={15} />
          <span title={root.path}>{root.label}</span>
        </div>
      )}
    </div>
  );
}

export function ConversationQuickAction({
  icon,
  label,
  onClick,
}: {
  icon: 'pin' | 'archive';
  label: string;
  onClick: () => void;
}) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        {...{ interestfor: id }}
        className="conversation-quick-action"
        aria-label={label}
        onClick={onClick}
      >
        <Icon name={icon} size={16} />
      </button>
      <span id={id} popover="hint" role="tooltip" className="conversation-action-tip">
        {label}
      </span>
    </>
  );
}
