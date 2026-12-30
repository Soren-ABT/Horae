import { locale, t } from '../../i18n.js';
import type { KnowledgeCollectionPage } from '../../../../../../packages/contracts/src/user-knowledge.js';

export type LibraryDocument = KnowledgeCollectionPage['documents'][number];
const dateFormats = new Map<string, Intl.DateTimeFormat>();
export function date(value: string) {
  const language = locale();
  let formatter = dateFormats.get(language);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormats.set(language, formatter);
  }
  return formatter.format(new Date(value));
}
export const filename = (document: LibraryDocument) =>
  document.path.split('/').at(-1) ?? document.path;
export const failureMessage = (failure: unknown) =>
  failure instanceof Error ? failure.message : t('暂时无法读取资料，请重试。');
