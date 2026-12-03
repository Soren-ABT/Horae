import { randomBytes } from 'node:crypto';
import { NativePipeServer, requestNativePipe } from '../packages/host/src/index.js';
import { afterEach, expect, it, vi } from 'vitest';
import {
  authenticatedRequest,
  MAX_AUTHENTICATED_RESPONSE_BYTES,
  PipeAuthenticator,
} from '../packages/control/src/pipe-auth.js';
import {
  ReasoningViewPages,
  OpenReasoningViewSchema,
  type ReasoningViewPage,
} from '../packages/control/src/reasoning-view-pages.js';
import { reasoningViewReader } from '../packages/control/src/reasoning-view-reader.js';
import { longDiscussion } from './fixtures/reasoning-long-dialogue.js';

const address = { taskId: 'sidebar-task', workUnitId: 'discussion' };
const identity = {
  protocolVersion: 1 as const,
  instanceId: 'local-test',
  dataDirHash: 'local-test',
  ownerEpoch: 1,
};

afterEach(() => vi.useRealTimers());

it.runIf(process.platform === 'win32')(
  'round trips the fifty-round view over the actual Windows named pipe',
  async () => {
    const view = longDiscussion();
    const pages = new ReasoningViewPages();
    const key = randomBytes(32);
    const name = 'horae-view-' + randomBytes(16).toString('hex');
    let frames = 0,
      largestFrame = 0;
    const auth = new PipeAuthenticator(key, identity, async (method, input) => {
      if (method === 'desktop.readReasoningViewPage') return pages.read(input);
      const request = OpenReasoningViewSchema.parse(input);
      return pages.open(view, request.knownDigest);
    });
    const server = await NativePipeServer.open({
      name,
      onRequest: async (bytes) => {
        const response = await auth.handle(bytes);
        largestFrame = Math.max(largestFrame, response.byteLength);
        frames++;
        return response;
      },
    });
    try {
      const client = reasoningViewReader({
        request: <T>(method: string, params?: unknown) =>
          authenticatedRequest<T>(
            key,
            identity,
            (bytes) => requestNativePipe(name, bytes),
            method,
            params,
          ),
      });
      const durations: number[] = [];
      let readFrames = 0;
      for (let i = 0; i < 3; i++) {
        const previous = frames,
          start = performance.now();
        const result = await client.changes(address);
        durations.push(Math.round(performance.now() - start));
        readFrames = frames - previous;
        expect(result.view).toEqual(view);
        expect(await client.changes({ ...address, knownDigest: result.digest })).toEqual({
          digest: result.digest,
          view: null,
        });
      }
      expect(largestFrame).toBeLessThan(MAX_AUTHENTICATED_RESPONSE_BYTES);
      console.info(
        JSON.stringify({
          transport: 'windows-named-pipe',
          rawBytes: Buffer.byteLength(JSON.stringify(view)),
          readFrames,
          largestFrame,
          readMs: durations,
        }),
      );
    } finally {
      await server.close();
      pages.close();
      key.fill(0);
    }
  },
  60_000,
);

it('reads fifty rounds as one exact version over authenticated frames and revalidates action changes', async () => {
  const view = longDiscussion();
  const pages = new ReasoningViewPages(0); // Exercise anonymous file-backed pages too.
  const key = randomBytes(32);
  let frames = 0,
    maxFrame = 0,
    edits = 0;
  const server = new PipeAuthenticator(key, identity, async (method, raw) => {
    if (method === 'legacy-full-view') return view;
    if (method === 'desktop.readReasoningViewPage') return pages.read(raw);
    expect(method).toBe('desktop.openReasoningView');
    const request = OpenReasoningViewSchema.parse(raw);
    if (request.method === 'desktop.controlUserReasoning') edits++;
    return pages.open(view, request.knownDigest);
  });
  const wire = async (bytes: Uint8Array) => {
    const response = await server.handle(bytes);
    frames++;
    maxFrame = Math.max(maxFrame, response.length);
    return response;
  };
  const transport = {
    request: <T>(method: string, params?: unknown) =>
      authenticatedRequest<T>(key, identity, wire, method, params),
  };
  try {
    const rawBytes = Buffer.byteLength(JSON.stringify(view));
    expect(rawBytes).toBeGreaterThan(MAX_AUTHENTICATED_RESPONSE_BYTES);
    await expect(transport.request('legacy-full-view')).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
    const client = reasoningViewReader(transport);
    const result = await client.changes(address);
    expect(result.view).toEqual(view);
    const readFrames = frames - 2;
    const unchanged = await client.changes({ ...address, knownDigest: result.digest });
    expect(unchanged).toEqual({ digest: result.digest, view: null });
    view.allowedActions.cancel = !view.allowedActions.cancel;
    const changed = await client.changes({ ...address, knownDigest: result.digest });
    expect(changed.digest).not.toBe(result.digest);
    expect(changed.view?.allowedActions).toEqual(view.allowedActions);
    expect(await client.invoke('desktop.controlUserReasoning', address)).toEqual(view);
    expect(edits).toBe(1);
    expect(maxFrame).toBeLessThan(MAX_AUTHENTICATED_RESPONSE_BYTES);
    console.info(JSON.stringify({ rawBytes, readFrames, largestFrameBytes: maxFrame }));
  } finally {
    pages.close();
  }
}, 30_000);

it('pins in-flight bytes, checks the work-unit identity and expires abandoned transfers', () => {
  vi.useFakeTimers();
  const view = longDiscussion();
  const pages = new ReasoningViewPages();
  const result = pages.open(view) as ReasoningViewPage;
  const offset = Buffer.from(result.base64, 'base64').length;
  const cursor = { ...address, transferId: result.transferId, offset };
  const before = pages.read(cursor);
  view.unit.dialogue!.rounds.splice(0, 20);
  expect(pages.read(cursor)).toEqual(before);
  expect(() => pages.read({ ...cursor, taskId: 'another-task' })).toThrow();
  expect(() => pages.read({ ...cursor, workUnitId: 'another-unit' })).toThrow();
  expect(() => pages.read({ ...cursor, offset: offset + 1 })).toThrow();
  vi.advanceTimersByTime(61_000);
  expect(() => pages.read(cursor)).toThrow('snapshot is unavailable');
  pages.close();
});

it.each(['desktop.controlUserReasoning', 'desktop.adoptUserReasoning'] as const)(
  'recovers an expired %s response from its bound work unit without repeating the mutation',
  async (method) => {
    const view = longDiscussion();
    const handoffId = 'handoff-1';
    view.handoffs.push({
      ...address,
      id: handoffId,
      createdSequence: 1,
      candidateTurnId: 'candidate',
      producerEpoch: 1,
      reportArtifactHash: 'a'.repeat(64),
      candidateArtifactHash: 'b'.repeat(64),
      artifactHash: 'c'.repeat(64),
      consumerTaskId: address.taskId,
      consumerScopeId: 'root',
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      sourceRevisionHash: null,
      freshness: 'CURRENT',
    });
    const input =
      method === 'desktop.adoptUserReasoning'
        ? {
            taskId: address.taskId,
            handoffId,
            expectedRevision: 1,
            decision: 'INCLUDE',
            reason: 'Use the reviewed result.',
          }
        : address;
    const pages = new ReasoningViewPages();
    const opened: string[] = [];
    let expire = true;
    const client = reasoningViewReader({
      request: async <T>(method: string, raw?: unknown) => {
        if (method === 'desktop.openReasoningView') {
          const request = OpenReasoningViewSchema.parse(raw);
          opened.push(request.method);
          if (request.method === 'desktop.getUserReasoning') expect(request.input).toEqual(address);
          return pages.open(view, request.knownDigest) as T;
        }
        if (expire) {
          expire = false;
          pages.close();
        }
        return pages.read(raw) as T;
      },
    });
    try {
      expect(await client.invoke(method, input)).toEqual(view);
      expect(opened).toEqual([method, 'desktop.getUserReasoning']);
    } finally {
      pages.close();
    }
  },
);

it('rejects an adoption response for another handoff in the same task', async () => {
  const view = longDiscussion();
  const client = reasoningViewReader({
    request: async <T>() => ({ kind: 'VIEW', view, digest: 'a'.repeat(64) }) as T,
  });
  await expect(
    client.invoke('desktop.adoptUserReasoning', {
      taskId: address.taskId,
      handoffId: 'other',
      expectedRevision: 1,
      decision: 'DEFER',
      reason: 'Await another reading.',
    }),
  ).rejects.toThrow('REASONING_VIEW_MISMATCH');
});

it('binds both inline and paged responses to the requested conversation before reading additional pages', async () => {
  const view = longDiscussion();
  const pages = new ReasoningViewPages();
  const first = pages.open(view) as ReasoningViewPage;
  try {
    const wrong = { taskId: 'other-task', workUnitId: address.workUnitId };
    for (const value of [first, { kind: 'VIEW', view, digest: first.digest }]) {
      const request = vi.fn(async <T>() => value as T);
      await expect(reasoningViewReader({ request }).changes(wrong)).rejects.toThrow(
        'REASONING_VIEW_MISMATCH',
      );
      expect(request).toHaveBeenCalledTimes(1);
    }
  } finally {
    pages.close();
  }
});
