import { describe, expect, it } from 'vitest';
import {
  BrowserToolResultSchema,
  type BrowserToolCall,
} from '../packages/contracts/src/browser.js';
import { BrowserQueue } from '../packages/control/src/browser-queue.js';

const call: BrowserToolCall = {
  name: 'browser.control',
  arguments: { command: 'open', url: 'https://example.com' },
};

function result() {
  return BrowserToolResultSchema.parse({
    status: 'OK',
    command: 'open',
    tabId: null,
    url: 'https://example.com',
    title: 'Example',
    text: null,
    truncated: false,
    screenshotPath: null,
    bytes: 0,
    scannedBytes: 0,
    elapsedMs: 1,
    message: null,
  });
}

describe('browser command queue', () => {
  it('hands one command to the host and resolves the runner', async () => {
    const queue = new BrowserQueue();
    const work = queue.enqueue({
      taskId: 'task-1',
      requestId: 'request-1',
      call,
      origins: ['https://example.com'],
    });
    const claimed = await queue.claim(100);
    expect(claimed?.id).toBe('request-1');
    expect(claimed?.origins).toEqual(['https://example.com']);
    expect(queue.pending()).toBe(1);
    expect(queue.settle({ id: 'request-1', taskId: 'task-1', result: result() })).toBe(true);
    await expect(work).resolves.toMatchObject({ status: 'OK' });
    expect(queue.pending()).toBe(0);
  });

  it('returns null when the host has nothing to claim', async () => {
    const queue = new BrowserQueue();
    await expect(queue.claim(10)).resolves.toBeNull();
  });

  it('does not hand the same command to two claims', async () => {
    const queue = new BrowserQueue();
    const work = queue.enqueue({
      taskId: 'task-1',
      requestId: 'request-1',
      call,
      origins: ['https://example.com'],
    });
    void work.catch(() => {});
    const first = await queue.claim(100);
    const second = await queue.claim(10);
    expect(first?.id).toBe('request-1');
    expect(second).toBeNull();
    queue.close();
  });

  it('rejects a settlement from another task', async () => {
    const queue = new BrowserQueue();
    const work = queue.enqueue({
      taskId: 'task-1',
      requestId: 'request-1',
      call,
      origins: ['https://example.com'],
    });
    await queue.claim(100);
    expect(queue.settle({ id: 'request-1', taskId: 'task-2', result: result() })).toBe(false);
    queue.close('TEST_CLOSE');
    await expect(work).rejects.toThrow(/TEST_CLOSE/);
  });

  it('binds each pending identity to one task, grant and command through settlement', async () => {
    const queue = new BrowserQueue();
    const input = {
      taskId: 'task-1',
      requestId: 'same',
      call,
      origins: ['https://example.com'],
      authorizationVersion: 1,
    };
    const work = queue.enqueue(input);
    try {
      expect(queue.enqueue(structuredClone(input))).toBe(work);
      expect(queue.settle({ id: 'same', taskId: input.taskId, result: result() })).toBe(false);
      await expect(queue.enqueue({ ...input, taskId: 'task-2' })).rejects.toThrow(
        'BROWSER_REQUEST_CONFLICT',
      );
      await expect(queue.enqueue({ ...input, authorizationVersion: 2 })).rejects.toThrow(
        'BROWSER_REQUEST_CONFLICT',
      );
      await queue.claim(0);
      expect(
        queue.settle({
          id: 'same',
          taskId: input.taskId,
          result: { ...result(), command: 'snapshot' },
        }),
      ).toBe(false);
      expect(queue.settle({ id: 'same', taskId: input.taskId, result: result() })).toBe(true);
      await expect(work).resolves.toEqual(result());
    } finally {
      queue.close();
      await work.catch(() => {});
    }
  });

  it('rejects a pending command when the host closes', async () => {
    const queue = new BrowserQueue();
    const work = queue.enqueue({
      taskId: 'task-1',
      requestId: 'request-1',
      call,
      origins: ['https://example.com'],
    });
    queue.close();
    await expect(work).rejects.toThrow(/BROWSER_HOST_CLOSED/);
  });
});
