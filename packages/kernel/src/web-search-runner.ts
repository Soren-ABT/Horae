import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import {
  type WebSearchToolDescriptor,
  type WebSearchToolResult,
} from '../../contracts/src/web-search.js';
import type { KernelClient, TaskView } from './index.js';
import { searchPublicWeb } from './net-search.js';

export interface WebSearchExecutionPort {
  credential(reference: string): Promise<string>;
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
    if (!options.webSearch)
      throw new HoraeError('NET_SEARCH_EXECUTOR_REQUIRED', 'Search requires a configured vault');
    const credential = await options.webSearch.credential(webSearch.credentialRef);
    const current = await client.request<WebSearchToolDescriptor['webSearch'] | null>(
      'network.searchLease',
      identity,
    );
    if (
      current?.profileRevision !== webSearch.profileRevision ||
      current.credentialRef !== webSearch.credentialRef
    )
      throw new HoraeError(
        'NET_SEARCH_AUTHORIZATION_CHANGED',
        'The search release is no longer current',
      );
    result = {
      name: 'net.search',
      status: 'OK',
      payload: await searchPublicWeb(descriptor.call.arguments, credential, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.webSearch.fetch ? { fetch: options.webSearch.fetch } : {}),
      }),
    };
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
      executorVersion: 'brave-search-v1',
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
