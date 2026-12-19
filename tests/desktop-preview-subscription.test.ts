import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type {
  AssistantPreviewPage,
  ReadAssistantPreview,
} from '../packages/contracts/src/assistant-preview.js';
import {
  openPreviewChannel,
  requestPreviewFrame,
} from '../packages/control/src/preview-channel.js';
import { authenticatedRequest } from '../packages/control/src/pipe-auth.js';
import { PreviewReaders } from '../packages/control/src/preview-readers.js';
import {
  mergeAssistantPreview,
  previewNeedsBaseline,
} from '../apps/desktop/src/renderer/features/chat/assistant-preview.js';

const base: AssistantPreviewPage = {
  operationId: 'model-1',
  fromSequence: 0,
  nextSequence: 1,
  text: 'A',
  reset: true,
  truncated: false,
};

describe('desktop preview subscription', () => {
  it('applies adjacent pages once and asks for a snapshot on a gap or overlap', () => {
    const delta = { ...base, fromSequence: 1, nextSequence: 3, text: 'B', reset: false };
    const current = mergeAssistantPreview(base, delta);
    expect(current?.text).toBe('AB');
    expect(mergeAssistantPreview(current, delta)).toBe(current);
    expect(mergeAssistantPreview(current, base)).toBe(current);
    for (const fromSequence of [1, 4]) {
      const outOfOrder = { ...delta, fromSequence, nextSequence: 5, text: 'BC' };
      expect(previewNeedsBaseline(current, outOfOrder)).toBe(true);
      expect(mergeAssistantPreview(current, outOfOrder)).toBe(current);
    }
    expect(mergeAssistantPreview(current, { ...base, nextSequence: 5, text: 'ABC' })?.text).toBe(
      'ABC',
    );
    expect(previewNeedsBaseline(current, { ...delta, operationId: 'model-2' })).toBe(true);
    expect(mergeAssistantPreview(current, { ...base, operationId: 'retired', text: '' })).toBe(
      current,
    );
  });

  it('bounds stalled readers and releases only the selected task/run/reader', async () => {
    const readers = new PreviewReaders();
    const target = { taskId: 'task', runId: 'run', waitMs: 8000 };
    const pending = Array.from({ length: 64 }, () => {
      const readerId = randomUUID();
      return { readerId, done: readers.read({ ...target, readerId }, () => null) };
    });
    try {
      await expect(readers.read({ ...target, readerId: randomUUID() }, () => null)).rejects.toThrow(
        'BUSY',
      );
      await readers.read({ ...target, readerId: pending[0]!.readerId, release: true }, () => null);
      await expect(pending[0]!.done).resolves.toBeNull();
      const other = readers.read({ ...target, runId: 'other', readerId: randomUUID() }, () => null);
      readers.changed('task', 'run');
      await Promise.all(pending.map((entry) => entry.done));
      readers.close();
      await expect(other).resolves.toBeNull();
    } finally {
      readers.close();
    }
  });

  it('wakes two signed readers over independent connections and rejects a different key', async () => {
    const key = randomBytes(32);
    const identity = {
      protocolVersion: 1 as const,
      instanceId: randomUUID(),
      ownerEpoch: 1,
      dataDirHash: 'a'.repeat(64),
    };
    const readers = new PreviewReaders();
    let page: AssistantPreviewPage | null = null;
    let samples = 0;
    let waiting!: () => void;
    const bothWaiting = new Promise<void>((done) => {
      waiting = done;
    });
    const channel = await openPreviewChannel(key, identity, async (raw) => {
      const input = raw as ReadAssistantPreview;
      return readers.read(input, () => {
        if (++samples === 2) waiting();
        return page;
      });
    });
    const send = (bytes: Uint8Array) =>
      requestPreviewFrame(channel.port, bytes, AbortSignal.timeout(2000));
    const follow = (secret: Buffer) =>
      authenticatedRequest<AssistantPreviewPage | null>(
        secret,
        identity,
        send,
        'desktop.readAssistantPreview',
        { taskId: 'task', runId: 'run', readerId: randomUUID(), waitMs: 1500 },
      );
    try {
      await expect(follow(randomBytes(32))).rejects.toThrow();
      await expect(authenticatedRequest(key, identity, send, 'shutdown')).rejects.toThrow(
        'UNKNOWN_PREVIEW_METHOD',
      );
      const unsigned = await send(Buffer.from(JSON.stringify({ kind: 'request' })));
      expect(JSON.parse(Buffer.from(unsigned).toString('utf8'))).toEqual({ error: 'AUTH_FAILED' });
      expect(samples).toBe(0);
      const reads = [follow(key), follow(key)];
      await bothWaiting;
      readers.changed('another-task', 'run');
      expect(samples).toBe(2);
      page = base;
      readers.changed('task', 'run');
      await expect(Promise.all(reads)).resolves.toEqual([base, base]);
      expect(samples).toBe(4);
    } finally {
      readers.close();
      channel.close();
    }
  });
});
