import { t } from './i18n.js';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { PreparedAttachmentItem } from '../../../../packages/contracts/src/attachments.js';
import type { KnowledgeReaderScope } from './features/library/pdf-reader.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-document-preview.js';

export type OpenAttachment = {
  item: PreparedAttachmentItem;
  scope: KnowledgeReaderScope;
  createdAt: string;
  trigger: HTMLElement;
};

export function AttachmentPreview({
  opened,
  onClose,
}: {
  opened: OpenAttachment;
  onClose: () => void;
}) {
  const [host] = useState(
    () =>
      opened.trigger.closest('.chat-workspace') ??
      document.querySelector('.main-pane') ??
      document.body,
  );
  return createPortal(
    <KnowledgeDocumentPreview
      document={opened.item.document}
      collection={{
        id: opened.item.binding.collectionId,
        generationHash: opened.item.binding.generationHash,
        label: opened.scope.kind === 'TASK' ? t('消息附件') : t('聊天附件'),
        createdAt: opened.createdAt,
      }}
      scope={opened.scope}
      returnFocus={opened.trigger}
      onClose={onClose}
    />,
    host,
  );
}
