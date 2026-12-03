import { toast } from './ui/toast.js';
import { readStoredText, type StoredText } from './features/chat/stored-message-content.js';

/** Native clipboard errors stay local to the requested message interaction. */
export function copyWorkspaceMessage(message: StoredText): void {
  void readStoredText(message)
    .then((text) => window.horae.copyText({ text }))
    .then(() => toast({ title: '已复制消息', tone: 'success' }))
    .catch((error) => toast({ title: '复制失败', description: String(error), tone: 'error' }));
}

export function speakWorkspaceMessage(message: StoredText, speak: (text: string) => void): void {
  void readStoredText(message)
    .then(speak)
    .catch((error) => toast({ title: '无法朗读消息', description: String(error), tone: 'error' }));
}
