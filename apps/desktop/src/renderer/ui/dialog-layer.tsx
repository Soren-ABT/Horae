import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './layers.css';

type DialogLayerProps = {
  className: string;
  children: ReactNode;
  onDismiss: () => void;
};

/**
 * Keep the role and accessible name on the inner panel. A portal escapes the
 * sidebar and header stacking contexts. Only a complete click on the scrim
 * dismisses it, so selecting text across the edge cannot activate a control below.
 *
 * <DialogLayer className="hp-dialog-backdrop" onDismiss={close}>
 *   <div ref={panel} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} />
 * </DialogLayer>
 */
export function DialogLayer({ className, onDismiss, children, ...data }: DialogLayerProps) {
  const pressed = useRef(false);
  return createPortal(
    <div
      {...data}
      role="presentation"
      className={'ui-dialog-layer ' + className}
      onPointerDown={(event) => {
        pressed.current =
          event.target === event.currentTarget && event.button === 0 && event.isPrimary;
        if (pressed.current) event.preventDefault();
      }}
      onPointerUp={(event) => {
        if (event.target !== event.currentTarget) pressed.current = false;
      }}
      onPointerCancel={() => {
        pressed.current = false;
      }}
      onClick={(event) => {
        const dismiss = pressed.current && event.target === event.currentTarget;
        pressed.current = false;
        if (dismiss) {
          event.stopPropagation();
          onDismiss();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
