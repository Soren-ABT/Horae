import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import type { NetSearchResult } from '../../contracts/src/net.js';
import {
  type WebSearchToolDescriptor,
  type WebSearchToolResult,
} from '../../contracts/src/web-search.js';
import type { KernelClient, TaskView } from './index.js';
import { searchPublicWeb } from './net-search.js';

export interface WebSearchExecutionPort {
  credential(reference: string): Promise<string>;
  searchExa?: (
    input: WebSearchToolDescriptor['call']['arguments'],
    signal?: AbortSignal,
  ) => Promise<NetSearchResult>;
  fetch?: typeof fetch;
}

export async function executeReleasedWebSearch(
  client: KernelClient,
  issued: UserToolNextResult,
  descriptor: WebSearchToolDescriptor,
  options: { webSearch?: WebSearchExecutionPort; signal?: AbortSignal },
): Promise<TaskView> {
  const task = issued.view.task;
  const { requestId, attemptId, argsHash, webSearch } = descriptor;
  const identity = { taskId: task.id, requestId, attemptId };
  let result: WebSearchToolResult;
  try {
    options.signal?.throwIfAborted();
    const executor = options.webSearch;
    if (!executor)
      throw new HoraeError('NET_SEARCH_EXECUTOR_REQUIRED', 'Search requires an execution service');
    const credential = webSearch.credentialRef
      ? await executor.credential(webSearch.credentialRef)
      : null;
    const current = await client.request<WebSearchToolDescriptor['webSearch'] | null>(
      'network.searchLease',
      identity,
    );
    if (
      current?.profileRevision !== webSearch.profileRevision ||
      current.provider !== webSearch.provider ||
      current.credentialRef !== webSearch.credentialRef
    )
      throw new HoraeError(
        'NET_SEARCH_AUTHORIZATION_CHANGED',
        'The search release is no longer current',
      );
    const input = descriptor.call.arguments;
    if (webSearch.provider === 'exa' && !executor.searchExa)
      throw new HoraeError('NET_SEARCH_EXECUTOR_REQUIRED', 'Public search is unavailable');
    const payload =
      webSearch.provider === 'exa'
        ? await executor.searchExa!(input, options.signal)
        : await searchPublicWeb(input, credential ?? '', {
            provider: webSearch.provider,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(executor.fetch ? { fetch: executor.fetch } : {}),
          });
    result = { name: 'net.search', status: 'OK', payload };
  } catch (error) {
    result = {
      name: 'net.search',
      status: 'ERROR',
      payload: { code: error instanceof HoraeError ? error.code : 'NET_SEARCH_RESULT_UNKNOWN' },
    };
  }
  const artifact = await client.putArtifact(canonicalJson(result));
  const receipt = await client.putArtifact(
    canonicalJson({
      version: 1,
      executorVersion: webSearch.provider + '-search-v1',
      requestId,
      attemptId,
      argsHash,
      profileRevision: webSearch.profileRevision,
      resultArtifactHash: artifact.hash,
    }),
  );
  return client.request('user.toolResult', {
    id: randomUUID(),
    taskId: task.id,
    ownerEpoch: task.ownerEpoch,
    requestId,
    receiptArtifactHash: receipt.hash,
  });
}
