import { useSyncExternalStore } from 'react';
import { t } from '../../i18n.js';

export const modes = ['auto', 'manual', 'full'] as const;
export type SummaryMode = (typeof modes)[number];
const storageKey = 'horae.summary.mode';
const listeners = new Set<() => void>();
function initialMode(): SummaryMode {
  try {
    const value = window.localStorage.getItem(storageKey);
    if (value === 'manual' || value === 'full') return value;
  } catch {
    /* Local-only preferences are optional. */
  }
  return 'auto';
}
let mode = initialMode();
let revision = 0;
const subscribe = (refresh: () => void) => {
  listeners.add(refresh);
  return () => {
    listeners.delete(refresh);
  };
};
const snapshot = () => revision;
export function useSummaryMode() {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return mode;
}

export function setSummaryMode(next: SummaryMode) {
  mode = next;
  revision++;
  choices.clear();
  try {
    window.localStorage.setItem(storageKey, next);
  } catch {
    /* In-memory mode is retained. */
  }
  for (const update of listeners) update();
}

export const summaryModeName = (mode: SummaryMode) =>
  mode === 'auto' ? t('自动预览') : mode === 'full' ? t('始终展开') : t('按需展开');
export const summaryModeHint = (mode: SummaryMode) =>
  mode === 'auto'
    ? t('思考时预览，开始回答后收起。')
    : mode === 'full'
      ? t('在会话中显示完整摘要。')
      : t('仅在点击时展开摘要。');

// The live article may be replaced by a tool receipt. Remember the reader's
// explicit choice for that operation only, never the provider's text.
export type SummaryChoice = 'closed' | 'excerpt' | 'full';
const choices = new Map<string, SummaryChoice>();
export const summaryRevision = () => revision;
export function rememberChoice(id: string | null | undefined, next: SummaryChoice) {
  if (!id) return;
  choices.delete(id);
  choices.set(id, next);
  if (choices.size > 128) choices.delete(choices.keys().next().value!);
}
export const choiceFor = (id?: string | null) => (id ? choices.get(id) : undefined);
export function summaryPresentation(
  mode: SummaryMode,
  thinking: boolean,
  choice?: SummaryChoice,
): SummaryChoice {
  return choice ?? (mode === 'full' ? 'full' : mode === 'auto' && thinking ? 'excerpt' : 'closed');
}
