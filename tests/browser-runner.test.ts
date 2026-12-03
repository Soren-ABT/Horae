import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { BrowserToolResultSchema } from '../packages/contracts/src/browser.js';
import type { UserToolNextResult, UserToolRequest } from '../packages/contracts/src/user-task.js';
import { executeReleasedBrowserTool } from '../packages/kernel/src/browser-runner.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function request(): UserToolRequest {
  return {
    id: 'request-1',
    taskId: 'task-1',
    sourceTurnId: 'turn-1',
    sourceOperationId: 'operation-1',
    sourceProposalHash: 'a'.repeat(64),
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    snapshotId: 'browser',
    manifestHash: '0'.repeat(64),
    capabilityManifestHash: 'b'.repeat(64),
    call: {
      name: 'browser.control',
      arguments: { command: 'open', url: 'https://example.com' },
    },
    argsHash: 'c'.repeat(64),
    state: 'DISPATCHED',
    reason: null,
    attemptId: 'attempt-1',
    attempt: 1,
    resultBytesReserved: 32768,
    scannedBytesReserved: 24576,
    resultArtifactHash: null,
    receiptArtifactHash: null,
    resultStatus: null,
    consumedByTurn: null,
  };
}

function issued(): UserToolNextResult {
  return {
    view: { task: { id: 'task-1', ownerEpoch: 1 } } as any,
    released: true,
    request: request(),
    descriptor: {
      requestId: 'request-1',
      attemptId: 'attempt-1',
      argsHash: 'c'.repeat(64),
      call: {
        name: 'browser.control',
        arguments: { command: 'open', url: 'https://example.com' },
      },
      browser: { origins: ['https://example.com'] },
      taskId: 'task-1',
    },
  };
}

const ok = BrowserToolResultSchema.parse({
  status: 'OK',
  command: 'open',
  tabId: null,
  url: 'https://example.com',
  title: 'Example',
  text: 'url=https://example.com',
  truncated: false,
  screenshotPath: null,
  bytes: 24,
  scannedBytes: 0,
  elapsedMs: 4,
  message: null,
});

function client() {
  const artifacts = new Map<string, string>();
  const calls: Array<{ method: string; params: any }> = [];
  const value = {
    putArtifact: async (content: string) => {
      const digest = hash(content);
      artifacts.set(digest, content);
      return { hash: digest, size: Buffer.byteLength(content) };
    },
    view: async () => ({ task: { id: 'task-1', ownerEpoch: 1 } }),
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      return { task: { id: 'task-1', ownerEpoch: 1 } };
    },
    artifacts,
    calls,
  };
  return value;
}

describe('browser tool runner', () => {
  it('writes a result, a receipt, and settles the kernel request', async () => {
    const fake = client();
    const port = { execute: vi.fn(async () => ok) };
    await expect(
      executeReleasedBrowserTool(fake as any, issued(), { browser: port }),
    ).resolves.toBeTruthy();
    expect(port.execute).toHaveBeenCalledWith({
      taskId: 'task-1',
      requestId: 'request-1',
      call: {
        name: 'browser.control',
        arguments: { command: 'open', url: 'https://example.com' },
      },
      origins: ['https://example.com'],
    });
    const settlement = fake.calls.find((call) => call.method === 'user.toolResult');
    expect(settlement).toBeDefined();
    const receipt = JSON.parse(fake.artifacts.get(settlement!.params.receiptArtifactHash)!) as {
      executorVersion: string;
      resultArtifactHash: string;
      requestId: string;
      attemptId: string;
    };
    expect(receipt.executorVersion).toBe('browser-v1');
    expect(receipt.requestId).toBe('request-1');
    expect(receipt.attemptId).toBe('attempt-1');
    const result = JSON.parse(fake.artifacts.get(receipt.resultArtifactHash)!) as {
      status: string;
      url: string;
    };
    expect(result.status).toBe('OK');
    expect(result.url).toBe('https://example.com');
  });

  it('turns a host timeout into a structured tool result instead of throwing', async () => {
    const fake = client();
    const port = {
      execute: vi.fn(async () => {
        throw new Error('BROWSER_HOST_TIMEOUT: no answer');
      }),
    };
    await executeReleasedBrowserTool(fake as any, issued(), { browser: port });
    const settlement = fake.calls.find((call) => call.method === 'user.toolResult');
    const receipt = JSON.parse(fake.artifacts.get(settlement!.params.receiptArtifactHash)!) as {
      resultArtifactHash: string;
    };
    const result = JSON.parse(fake.artifacts.get(receipt.resultArtifactHash)!) as {
      status: string;
      message: string;
    };
    expect(result.status).toBe('TIMEOUT');
    expect(result.message).toContain('BROWSER_HOST_TIMEOUT');
  });
});
