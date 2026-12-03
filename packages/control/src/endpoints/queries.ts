import { QueryKnowledgeLibraryInputSchema } from '../../../contracts/src/knowledge-library.js';
import { QueryNavigationIndexInputSchema } from '../../../contracts/src/navigation-query.js';
import { QueryProjectFileNamesInputSchema } from '../../../contracts/src/project-file-query.js';
import {
  QueryUserMessagesInputSchema,
  OpenUserMessageSearchSourceInputSchema,
} from '../../../contracts/src/message-search.js';
import { KernelClient } from '../../../kernel/src/index.js';
export interface QueriesPorts {
  client: Pick<KernelClient, 'request'>;
}
async function handleQueryKnowledgeLibrary(ports: QueriesPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.knowledgeLibrary',
    QueryKnowledgeLibraryInputSchema.parse(raw),
  );
}
async function handleQueryNavigationIndex(ports: QueriesPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.navigationQuery',
    QueryNavigationIndexInputSchema.parse(raw),
  );
}
async function handleQueryProjectFileNames(ports: QueriesPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.queryProjectFileNames',
    QueryProjectFileNamesInputSchema.parse(raw),
  );
}
async function handleQueryUserMessages(ports: QueriesPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.queryUserMessages', QueryUserMessagesInputSchema.parse(raw));
}
async function handleOpenUserMessageSearchSource(
  ports: QueriesPorts,
  raw: unknown,
): Promise<unknown> {
  return ports.client.request(
    'control.openUserMessageSearchSource',
    OpenUserMessageSearchSourceInputSchema.parse(raw),
  );
}
export const QueriesEndpoints = {
  'desktop.queryKnowledgeLibrary': handleQueryKnowledgeLibrary,
  'desktop.queryNavigationIndex': handleQueryNavigationIndex,
  'desktop.queryProjectFileNames': handleQueryProjectFileNames,
  'desktop.queryUserMessages': handleQueryUserMessages,
  'desktop.openUserMessageSearchSource': handleOpenUserMessageSearchSource,
};
