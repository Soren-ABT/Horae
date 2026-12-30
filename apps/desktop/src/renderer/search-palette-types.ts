import { locale, t } from './i18n.js';
import type { NavigationIndexPage } from '../../../../packages/contracts/src/navigation-query.js';
import type {
  ProjectFileNamesPage,
  ProjectFileQueryScope,
} from '../../../../packages/contracts/src/project-file-query.js';
import type { KnowledgeLibraryPage } from '../../../../packages/contracts/src/knowledge-library.js';
import type {
  QueryUserMessagesInput,
  UserMessageSearchHit,
  UserMessageSearchPage,
} from '../../../../packages/contracts/src/message-search.js';
import type { SearchCommand } from './command-registry.js';
import type { IconName } from './icons.js';
export interface SearchPaletteProps {
  open: boolean;
  initialCategory?: 'all' | 'commands';
  onCategory?: (category: Category) => void;
  onClose: () => void;
  commands: SearchCommand[];
  messageTaskId: string | null;
  messageNextSequence?: number;
  onMessage: (hit: UserMessageSearchHit) => void;
  fileScope: ProjectFileQueryScope | null;
  fileScopeStatus?: 'loading' | 'ready' | 'unavailable' | 'error';
  fileScopeMessage?: string;
  onRetryFileScope?: () => void;
  onConversation: (
    item: Extract<NavigationIndexPage, { realm: 'conversations' }>['items'][number],
  ) => void;
  onProject: (item: Extract<NavigationIndexPage, { realm: 'projects' }>['items'][number]) => void;
  onKnowledge: (item: KnowledgeLibraryPage['items'][number]) => void;
  onFile: (item: ProjectFileNamesPage['items'][number], scope: ProjectFileQueryScope) => void;
}
export type MetadataDomain = 'conversations' | 'projects' | 'knowledge' | 'files';
export type Domain = MetadataDomain | 'messages';
export type Category = 'all' | Domain | 'commands';
export type Cursor = { catalogHash: string; offset: number; version?: 2 };
export type ResultRow = {
  key: string;
  label: string;
  detail: string;
  icon: IconName;
  invoke: () => void;
  disabled?: boolean;
  /** Render the right-hand detail as a key cap instead of plain text. */
  chip?: boolean;
  excerpt?: { text: string; start: number; end: number };
};
export type Group = {
  items: ResultRow[];
  total: number | null;
  nextCursor: Cursor | null;
  loading: boolean;
  error: string;
};
export type MessageGroup = {
  items: ResultRow[];
  page: UserMessageSearchPage | null;
  loading: boolean;
  error: string;
};
export const emptyMessages = (): MessageGroup => ({
  items: [],
  page: null,
  loading: false,
  error: '',
});
export const domains: Domain[] = ['conversations', 'messages', 'projects', 'knowledge', 'files'];
export const labels: Record<Category, string> = {
  all: '全部',
  conversations: '聊天',
  messages: '文本',
  projects: '项目',
  knowledge: '资料空间',
  files: '文件',
  commands: '操作',
};
export function categoryLabel(value: Category) {
  if (locale() === 'zh-CN') return labels[value];
  if (value === 'all') return t('所有结果');
  if (value === 'files') return t('文件列表');
  if (value === 'conversations') return t('聊天列表');
  return t(labels[value]);
}
export const categoryOrder: Category[] = [
  'all',
  'commands',
  'conversations',
  'projects',
  'knowledge',
  'files',
  'messages',
];
export const emptyGroup = (): Group => ({
  items: [],
  total: null,
  nextCursor: null,
  loading: false,
  error: '',
});
export const emptyGroups = (): Record<MetadataDomain, Group> => ({
  conversations: emptyGroup(),
  projects: emptyGroup(),
  knowledge: emptyGroup(),
  files: emptyGroup(),
});
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : t('搜索暂时不可用，请重试。');
export const bytes = (size: number) =>
  size < 1024 ? `${size} bytes` : `${Math.ceil(size / 1024)} KiB`;
export type MetadataState = {
  key: string;
  groups: Record<MetadataDomain, Group>;
};
export type MessageState = { key: string; group: MessageGroup };
export interface SearchQueryContext {
  requestKey: string;
  search: string;
  category: Category;
  scope: ProjectFileQueryScope | null;
  fileScopeStatus: NonNullable<SearchPaletteProps['fileScopeStatus']>;
  messageTaskId: string | null;
  role: NonNullable<QueryUserMessagesInput['role']>;
  history: NonNullable<QueryUserMessagesInput['history']>;
}
