import type { ClipboardEvent } from 'react';
import { t } from './i18n.js';
import { toast } from './ui/toast.js';

// A maxlength textarea otherwise silently pastes the first part of an
// instruction. Account for replaced selections and textarea line endings.
export function pasteFits(
  input: Pick<HTMLTextAreaElement, 'maxLength' | 'value' | 'selectionStart' | 'selectionEnd'>,
  text: string,
) {
  const available =
    input.maxLength - input.value.length + (input.selectionEnd - input.selectionStart);
  return (
    input.maxLength < 0 ||
    text.length <= available ||
    text.replace(/\r\n/g, '\n').length <= available
  );
}

export function guardChatPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
  const input = event.currentTarget;
  if (event.defaultPrevented || input.disabled || input.readOnly || input.maxLength < 0) return;
  const text = event.clipboardData.getData('text/plain');
  if (!text || pasteFits(input, text)) return;
  event.preventDefault();
  toast({
    title: t('内容过长，未粘贴'),
    description: t('原草稿已保留。请分段粘贴。'),
    duration: 6000,
  });
}
