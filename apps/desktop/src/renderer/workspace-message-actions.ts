import { t } from './i18n.js';
import { toast } from './ui/toast.js';
import { readStoredText, type StoredText } from './features/chat/stored-message-content.js';

/** Native clipboard errors stay local to the requested message interaction. */
export async function copyWorkspaceMessage(message: StoredText): Promise<boolean> {
  try {
    const text = await readStoredText(message);
    await window.horae.copyText({ text });
    toast({ title: t('已复制消息'), tone: 'success' });
    return true;
  } catch (error) {
    toast({ title: t('复制失败'), description: String(error), tone: 'error' });
    return false;
  }
}

export function speakWorkspaceMessage(message: StoredText, speak: (text: string) => void): void {
  void readStoredText(message)
    .then(speak)
    .catch((error) =>
      toast({ title: t('无法朗读消息'), description: String(error), tone: 'error' }),
    );
}

export function copyReasoningSummary(text: string): void {
  void window.horae
    .copyText({ text })
    .then(() => toast({ title: t('已复制思考摘要'), tone: 'success' }))
    .catch((error) => toast({ title: t('复制失败'), description: String(error), tone: 'error' }));
}
