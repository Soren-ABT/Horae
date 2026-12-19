import { useId, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../../i18n.js';
import { Icon, type IconName } from '../../icons.js';
import { navigateMenu } from '../../ui/menu-navigation.js';
import type { UserWorkspaceController } from '../../user-workspace.js';
import './composer-delivery.css';

type Delivery = UserWorkspaceController['delivery'];
type Choice = { value: Delivery; label: string; hint: string };

export function DeliveryIcon({
  action,
  queued,
  size,
}: {
  action: Delivery | 'retry' | undefined;
  queued: boolean;
  size: number;
}) {
  if (action === 'interrupt')
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        data-icon="interrupt-and-send"
      >
        <path d="M5 20v-5.5A6.5 6.5 0 0 1 11.5 8H20m-5-5 5 5-5 5" />
        <path d="M12 17h8" />
      </svg>
    );
  const name: IconName =
    action === 'retry'
      ? 'refresh'
      : action === 'save'
        ? 'inbox'
        : action === 'advance' && queued
          ? 'queue'
          : 'arrow-up';
  return <Icon name={name} size={size} />;
}

function choices(queued: boolean, active: boolean, current: Delivery): Choice[] {
  const options: Choice[] = [
    {
      value: 'advance',
      label: queued ? t('排队') : t('提交并推进'),
      hint: queued
        ? t('当前执行结束这一轮后，按输入框上方的队列顺序处理待发消息。')
        : t('发送消息后继续本次对话。'),
    },
    {
      value: 'save',
      label: queued ? t('排队保存') : t('仅保存'),
      hint: t('补充任务记录，仅保存消息'),
    },
  ];
  if (active || current === 'interrupt')
    options.push({
      value: 'interrupt',
      label: t('中断并发送'),
      hint: t(
        '先停止当前执行并保存这条修改。若上一次调用的结果尚未确认，修改会留在待发消息里，核对后才能继续。',
      ),
    });
  return options;
}

/** This selects the delivery policy shared with Run history. Only the separate
 * submit gesture can send a message or request an interruption. */
export function ComposerDelivery({
  delivery,
  requiresQueue,
  active,
  setDelivery,
  submissionGesture,
}: Pick<
  UserWorkspaceController,
  'delivery' | 'requiresQueue' | 'active' | 'setDelivery' | 'submissionGesture'
>) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const options = choices(requiresQueue, active, delivery);
  const selected = options.find((option) => option.value === delivery)!;
  const label = t('消息投递方式') + ' · ' + selected.label;

  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    root.current
      ?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      ?.focus({ preventScroll: true });
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, active, requiresQueue]);

  return (
    <div
      ref={root}
      className="composer-delivery"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus({ preventScroll: true });
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="composer-delivery-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <Icon name="chevron-down" size={14} />
      </button>
      {open && (
        <div
          id={id}
          className="composer-popover composer-delivery-menu"
          role="menu"
          aria-label={t('消息投递方式')}
          onKeyDown={navigateMenu}
        >
          <div className="composer-menu-caption">{t('消息投递方式')}</div>
          {options.map((option) => (
            <button
              type="button"
              role="menuitemradio"
              key={option.value}
              aria-checked={option.value === delivery}
              aria-label={option.label}
              aria-description={option.hint}
              tabIndex={option.value === delivery ? 0 : -1}
              onClick={() => {
                submissionGesture.cancel();
                setDelivery(option.value);
                setOpen(false);
                trigger.current?.form
                  ?.querySelector<HTMLTextAreaElement>('#followup-message')
                  ?.focus({ preventScroll: true });
              }}
            >
              <DeliveryIcon action={option.value} queued={requiresQueue} size={17} />
              <strong>{option.label}</strong>
              <span>{option.hint}</span>
              {option.value === delivery && (
                <span className="composer-menu-check">
                  <Icon name="check" size={15} />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
