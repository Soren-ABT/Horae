import { t } from './i18n.js';
import { useRef, useState, type DragEvent } from 'react';
import type { AttachmentDraftController } from './attachments-ui.js';
import { Icon } from './icons.js';

function hasFiles(event: DragEvent) {
  return event.dataTransfer.types.includes('Files');
}

export function useAttachmentDrop(controller: AttachmentDraftController, disabled: boolean) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const enabled = !disabled && !controller.pending;
  return {
    over: over && enabled,
    handlers: {
      'data-horae-attachment-drop': enabled ? '' : undefined,
      onDragEnter(event: DragEvent) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth.current++;
        setOver(true);
      },
      onDragOver(event: DragEvent) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      },
      onDragLeave(event: DragEvent) {
        if (depth.current === 0) return;
        if (
          --depth.current === 0 ||
          !event.currentTarget.contains(event.relatedTarget as Node | null)
        ) {
          depth.current = 0;
          setOver(false);
        }
      },
      onDrop(event: DragEvent) {
        depth.current = 0;
        setOver(false);
        if (!hasFiles(event) && !event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (enabled) controller.addDroppedFiles(event.dataTransfer.files.length);
      },
    },
  };
}

export function AttachmentDropHint() {
  return (
    <div className="attachment-drop-hint" role="status">
      <span>
        <Icon name="paperclip" size={20} />
        {t('松开以附加文件')}
      </span>
    </div>
  );
}
