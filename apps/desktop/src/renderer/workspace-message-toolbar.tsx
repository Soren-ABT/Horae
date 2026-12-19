import { t } from './i18n.js';
import { useEffect, useId, useLayoutEffect, useState } from 'react';
import type { UserWorkspaceController } from './user-workspace.js';
import { Icon } from './icons.js';
import {
  copyReasoningSummary,
  copyWorkspaceMessage,
  speakWorkspaceMessage,
} from './workspace-message-actions.js';
import { usePopupMenu } from './ui/popup-menu.js';
export type MessageActionsProps = {
  item: UserWorkspaceController['page']['messages'][number];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  onForkMessage: (sequence: number) => void;
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  openPublic: UserWorkspaceController['openPublic'];
  turnTiming: UserWorkspaceController['turnTiming'];
};
function useMessageMenu() {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = usePopupMenu(open, () => setOpen(false));
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = menu.trigger.current;
    const panel = menu.root.current?.querySelector<HTMLElement>('[role="menu"]');
    const scroll = trigger?.closest('.chat-scroll');
    if (!trigger || !panel || !scroll) return;
    const place = () => {
      const button = trigger.getBoundingClientRect();
      const area = scroll.getBoundingClientRect();
      const above = button.top - area.top;
      const below = area.bottom - button.bottom;
      const opensBelow = above < panel.scrollHeight + 6 && below > above;
      panel.dataset.placement = opensBelow ? 'below' : 'above';
      panel.style.maxHeight = Math.max(0, (opensBelow ? below : above) - 4) + 'px';
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(scroll);
    scroll.addEventListener('scroll', place, { passive: true });
    return () => {
      resize.disconnect();
      scroll.removeEventListener('scroll', place);
    };
  }, [open, menu.trigger, menu.root]);
  return { open, setOpen, menu, menuId };
}

export function MessageActions(props: MessageActionsProps) {
  const { open, setOpen, menu, menuId } = useMessageMenu();
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(0), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    if (await copyWorkspaceMessage(props.item)) setCopied((count) => count + 1);
    else setCopied(0);
  };
  const speak = () => speakWorkspaceMessage(props.item, props.speakMessage);
  const choose = (action: () => void) => {
    menu.dismiss();
    action();
  };
  const timing = props.item.turnId ? props.turnTiming.get(props.item.turnId) : undefined;
  const helpful = !!props.helpful[props.item.artifactHash];
  const summary = props.item.reasoningSummary;
  return (
    <footer
      className="chat-message-actions"
      data-latest-answer={props.item.id === props.lastAssistantId || undefined}
    >
      <span
        className="chat-message-source"
        title={t('输入 v{input} / 契约 v{contract}', {
          input: props.item.inputVersion,
          contract: props.item.contractVersion,
        })}
      >
        {props.item.modelSource?.model ??
          (props.item.role === 'user' ? t('本地用户') : t('先前助手'))}
        {props.item.historical ? ' · ' + t('历史版本') : ''}
      </span>
      <button
        type="button"
        className="icon-button chat-message-action"
        aria-label={t('复制消息')}
        title={t('复制消息')}
        onClick={copy}
      >
        <Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      <div className="message-more" ref={menu.root}>
        <button
          ref={menu.trigger}
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={t('更多消息操作')}
          title={t('更多消息操作')}
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (!open && event.key === 'ArrowDown') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }
          }}
        >
          <Icon name="more" size={15} />
        </button>
        {open && (
          <div
            id={menuId}
            role="menu"
            aria-label={t('消息操作')}
            aria-describedby={
              timing || props.item.modelSource?.model ? menuId + '-time' : undefined
            }
            onKeyDown={(event) => {
              if (event.key === 'Tab') menu.dismiss();
              else menu.onMenuKeyDown(event);
            }}
          >
            {(timing || props.item.modelSource?.model) && (
              <span id={menuId + '-time'} className="chat-message-time">
                {props.item.modelSource?.model && (
                  <span className="chat-message-meta">{props.item.modelSource.model}</span>
                )}
                {timing && (
                  <span>
                    <Icon name="clock" size={13} /> {timing.clock}
                    {props.item.role === 'assistant' &&
                      ' · ' + t('用时 {duration}', { duration: timing.duration })}
                  </span>
                )}
              </span>
            )}
            <button role="menuitem" type="button" onClick={() => choose(copy)}>
              <Icon name={copied ? 'check' : 'copy'} size={15} />
              {t('复制')}
            </button>
            {summary && (
              <button
                role="menuitem"
                type="button"
                onClick={() => choose(() => copyReasoningSummary(summary))}
              >
                <Icon name="thinking" size={15} />
                {t('复制思考摘要')}
              </button>
            )}
            <button
              role="menuitem"
              type="button"
              onClick={() => choose(() => props.openPublic(props.item.artifactHash))}
            >
              <Icon name="file-text" size={15} />
              {t('查看原件')}
            </button>
            <button role="menuitem" type="button" onClick={() => choose(speak)}>
              <Icon name="speaker" size={15} />
              {t('朗读')}
            </button>
            <button
              role="menuitemcheckbox"
              type="button"
              aria-checked={helpful}
              onClick={() => choose(() => props.toggleHelpful(props.item.artifactHash))}
            >
              <Icon name="thumb" size={15} />
              {t('标记为有帮助')}
            </button>
            {!props.item.internal && !props.item.reasoningWorkUnitId && (
              <button
                role="menuitem"
                type="button"
                onClick={() => choose(() => props.onForkMessage(props.item.sequence))}
              >
                <Icon name="branch-chat" size={15} />
                {t('从此消息分叉')}
              </button>
            )}
          </div>
        )}
      </div>
    </footer>
  );
}
