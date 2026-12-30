import { useRef, useState, type ComponentPropsWithoutRef } from 'react';
import { Button, Dialog } from '../design/primitives.js';
import { t } from '../i18n.js';
import { menuOwnsKey } from '../ui/menu-navigation.js';

type Props = Pick<
  ComponentPropsWithoutRef<'form'>,
  'aria-label' | 'className' | 'onSubmit' | 'children'
> & {
  busy: boolean;
  onExit: () => void;
  hasSelection?: boolean;
};

/** Track only whether a field changed. Never read or copy form values. */
export function ResourceEditorForm({ busy, onExit, hasSelection, ...form }: Props) {
  const edited = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const stay = () => setConfirming(false);
  return (
    <>
      <form
        {...form}
        aria-busy={busy || undefined}
        onChangeCapture={(event) => {
          if (event.target instanceof HTMLInputElement && event.target.type === 'search') return;
          edited.current = true;
        }}
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('[data-editor-change]')) {
            edited.current = true;
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !menuOwnsKey(event)) return;
          if (event.currentTarget.querySelector('select:open, [popover]:popover-open[role="menu"]'))
            return;
          event.stopPropagation();
          event.preventDefault();
          if (event.repeat || busy || confirming) return;
          if (edited.current || hasSelection) setConfirming(true);
          else onExit();
        }}
      />
      <Dialog
        open={confirming}
        title={t('放弃未保存的更改？')}
        onClose={stay}
        footer={
          <>
            <Button data-initial-focus onClick={stay}>
              {t('继续编辑')}
            </Button>
            <Button variant="danger" onClick={onExit}>
              {t('放弃编辑')}
            </Button>
          </>
        }
      >
        {t('退出编辑后，刚才填写的内容会丢失。')}
      </Dialog>
    </>
  );
}
