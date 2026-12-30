import { t } from './i18n.js';
import { useEffect, useId, useState } from 'react';
import { usePopupMenu } from './ui/popup-menu.js';
import type { Mode } from '../shared/types.js';
import { modes, modePresentation } from './presentation.js';

export function ModeMenu({
  mode,
  onChange,
  className = '',
  fromTask = false,
  locked = false,
}: {
  mode: Mode;
  onChange: (mode: Mode) => void;
  className?: string;
  fromTask?: boolean;
  locked?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const popup = usePopupMenu(open, () => setOpen(false));
  const selected = modePresentation(mode);
  const current = t('当前模式：{name}', { name: t(selected.title) });
  useEffect(() => {
    if (locked) setOpen(false);
  }, [locked]);
  return (
    <div className={`mode-menu-root ${className}`} ref={popup.root}>
      <button
        type="button"
        className="mode-menu-trigger"
        ref={popup.trigger}
        aria-label={t('工作模式')}
        disabled={locked}
        aria-description={locked ? t('原提交核对完成前无法更改工作模式') : current}
        title={locked ? t('原提交核对完成前无法更改工作模式') : current}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => popup.onTriggerKeyDown(event, () => setOpen(true))}
      >
        <span>{t(selected.title)}</span>
      </button>
      {open && (
        <div
          id={id}
          className="mode-menu-panel"
          role="menu"
          aria-label={t('工作模式')}
          onKeyDown={popup.onMenuKeyDown}
        >
          {fromTask && (
            <p className="mode-menu-note">{t('选择其他模式会打开新聊天，当前任务保持不变。')}</p>
          )}
          {modes.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              aria-checked={item.id === mode}
              className="mode-menu-option"
              tabIndex={-1}
              onClick={() => {
                if (locked) return;
                onChange(item.id);
                popup.dismiss();
              }}
            >
              <span className="mode-menu-option-copy">
                <strong>{item.title}</strong>
                <small>{t(item.description)}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
