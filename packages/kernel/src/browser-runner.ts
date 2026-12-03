import { randomUUID } from 'node:crypto';
import {
  BrowserToolReceiptSchema,
  BrowserToolResultSchema,
  type BrowserToolCall,
  type BrowserToolDescriptor,
  type BrowserToolResult,
} from '../../contracts/src/browser.js';
import { canonicalJson } from '../../contracts/src/index.js';
import type { UserToolNextResult } from '../../contracts/src/user-task.js';
import type { KernelClient, TaskView } from './index.js';

export interface BrowserExecutionInput {
  taskId: string;
  requestId: string;
  call: BrowserToolCall;
  origins: string[];
  authorizationVersion?: number;
}

/** Implemented by the daemon queue; the Electron main process is the actual page host. */
export interface BrowserExecutionPort {
  execute(input: BrowserExecutionInput): Promise<BrowserToolResult>;
}

export interface BrowserExecutionOptions {
  browser?: BrowserExecutionPort;
}

function failed(
  call: BrowserToolCall,
  status: 'TIMEOUT' | 'ERROR',
  message: string,
): BrowserToolResult {
  return BrowserToolResultSchema.parse({
    status,
    command: call.arguments.command,
    tabId: null,
    url: null,
    title: null,
    text: null,
    truncated: false,
    screenshotPath: null,
    bytes: 0,
    scannedBytes: 0,
    elapsedMs: 0,
    message: message.slice(0, 2_048),
  });
}

/**
 * Execute one released browser call through the daemon-to-desktop queue.
 *
 * The daemon never touches Electron. It enqueues the exact call, waits for the
 * host to settle it, then writes the same artifact/receipt pair every other tool
 * uses. A host timeout becomes a structured tool result, not a crashed run.
 */
export async function executeReleasedBrowserTool(
  client: KernelClient,
  issued: UserToolNextResult,
  options: BrowserExecutionOptions,
): Promise<TaskView> {
  const { descriptor, request } = issued;
  if (!issued.released || !descriptor || !request || !('browser' in descriptor)) return issued.view;
  const browser = descriptor as BrowserToolDescriptor;
  let result: BrowserToolResult;
  try {
    if (!options.browser)
      throw new Error('BROWSER_HOST_UNAVAILABLE: the desktop host is not attached');
    result = BrowserToolResultSchema.parse(
      await options.browser.execute({
        taskId: request.taskId,
        requestId: browser.requestId,
        call: browser.call,
        origins: browser.browser.origins,
        ...(browser.browser.authorizationVersion !== undefined
          ? { authorizationVersion: browser.browser.authorizationVersion }
          : {}),
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = failed(
      browser.call,
      message.startsWith('BROWSER_HOST_TIMEOUT') ? 'TIMEOUT' : 'ERROR',
      message,
    );
  }
  const resultArtifact = await client.putArtifact(canonicalJson(result));
  const receipt = BrowserToolReceiptSchema.parse({
    version: 1,
    requestId: browser.requestId,
    attemptId: browser.attemptId,
    argsHash: browser.argsHash,
    executorVersion: 'browser-v1',
    resultArtifactHash: resultArtifact.hash,
  });
  const artifact = await client.putArtifact(canonicalJson(receipt));
  for (let retry = 0; ; retry++) {
    const current = await client.view(request.taskId);
    try {
      return await client.request<TaskView>('user.toolResult', {
        id: randomUUID(),
        taskId: request.taskId,
        ownerEpoch: current.task.ownerEpoch,
        requestId: request.id,
        receiptArtifactHash: artifact.hash,
      });
    } catch (error) {
      if (
        retry === 0 &&
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'STALE_OWNER'
      )
        continue;
      throw error;
    }
  }
}
