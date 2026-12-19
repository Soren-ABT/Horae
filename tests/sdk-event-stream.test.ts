import { expect, it, vi } from 'vitest';
import { HoraeClient } from '../packages/sdk/src/index.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import { MAX_SESSION_EVENT_BYTES } from '../packages/contracts/src/session-stream.js';

const ref = { sessionId: 'session', runId: 'run' };
const encoder = new TextEncoder();
const final = JSON.stringify({
  type: 'run.status',
  cursor: 1,
  run: { id: 'run', outcome: 'DELIVERED', reason: null, stepsAllocated: 1, maxSteps: 1 },
});
function client(chunks: Array<string | Uint8Array>, cancel?: () => void) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      if (!cancel) controller.close();
    },
    cancel,
  });
  return new HoraeClient({
    server: 'http://127.0.0.1',
    token: 'a'.repeat(32),
    fetch: async () => new Response(stream),
  });
}

it('decodes UTF-8 across chunks and counts each frame in wire bytes', async () => {
  const preview = {
    type: 'output.preview',
    operationId: 'op',
    nextSequence: 1,
    fromSequence: 0,
    preparingTools: 2,
    text: '汉🙂',
    truncated: false,
    reset: false,
  };
  const encoded = encoder.encode(JSON.stringify(preview) + '\n' + final + '\n');
  const split = encoded.indexOf(0xe6) + 1;
  const api = client([encoded.subarray(0, split), encoded.subarray(split)]);
  const received = vi.fn();
  expect(await Array.fromAsync(api.events(ref, { onReceive: received }))).toEqual([
    preview,
    JSON.parse(final),
  ]);
  expect(received).toHaveBeenCalledTimes(2);
  received.mockClear();
  const durable = client([encoded]);
  expect(
    await Array.fromAsync(durable.events(ref, { includePreview: false, onReceive: received })),
  ).toEqual([JSON.parse(final)]);
  expect(received).toHaveBeenCalledTimes(1);
  await expect(
    client([])
      .events(ref, { includePreview: false, preview: { operationId: 'op', nextSequence: 1 } })
      .next(),
  ).rejects.toMatchObject({ code: 'INVALID_CURSOR', status: 400 });
  const prefix = JSON.stringify({ ...preview, text: '汉'.repeat(90_000) });
  await expect(
    Array.fromAsync(client([prefix + '\n' + final + '\n']).events(ref)),
  ).rejects.toMatchObject({ code: 'INVALID_CONTROL_RESPONSE' });
});

it('streams a JSON-escaped preview within the wire limit and continues to the durable message', async () => {
  const preview = new AssistantPreview('op');
  const raw = '开头🙂' + '\u0001'.repeat(65_536);
  preview.observe({ type: 'text', delta: raw.slice(0, 20_000) }, 1);
  preview.observe({ type: 'text', delta: raw.slice(20_000) }, 2);
  const page = preview.read({})!;
  const line = JSON.stringify({ type: 'output.preview', ...page });
  expect(page.truncated).toBe(true);
  expect(page.text.length).toBeGreaterThan(40_000);
  expect(raw.startsWith(page.text)).toBe(true);
  expect(encoder.encode(line).length).toBeLessThanOrEqual(MAX_SESSION_EVENT_BYTES);
  const message = {
    type: 'message',
    sequence: 1,
    at: 1,
    message: { id: 'm', sequence: 1, role: 'assistant', text: '保存的消息', truncated: false },
  };
  const events = await Array.fromAsync(
    client([line + '\n', JSON.stringify(message) + '\n' + final + '\n']).events(ref),
  );
  expect(events).toEqual([JSON.parse(line), message, JSON.parse(final)]);
});

it.each([
  ['malformed JSON', '{broken}\n'],
  ['malformed UTF-8', Uint8Array.of(0xc3, 0x28, 0x0a)],
  ['missing run', '{"type":"run.status"}\n'],
  ['unknown outcome', '{"type":"run.status","run":{"outcome":"MYSTERY"}}\n'],
  ['unknown event kind', '{"type":"run.somethingElse"}\n'],
  ['incomplete message', '{"type":"message","sequence":1,"at":2,"message":{"role":"assistant"}}\n'],
  [
    'invalid preview cursor',
    '{"type":"output.preview","operationId":"op","nextSequence":-1,"reset":false,"truncated":false,"text":"x"}\n',
  ],
  [
    'incomplete terminal result',
    '{"type":"run.status","cursor":1,"run":{"outcome":"DELIVERED"}}\n',
  ],
  ['invalid error fields', '{"type":"stream.error","code":3}\n'],
] as const)(
  'reports %s using the SDK protocol error and releases the stream',
  async (_name, frame) => {
    const cancelled = vi.fn();
    await expect(client([frame], cancelled).events(ref).next()).rejects.toMatchObject({
      name: 'HoraeApiError',
      code: 'INVALID_CONTROL_RESPONSE',
    });
    expect(cancelled).toHaveBeenCalledOnce();
  },
);

it('keeps workspace watches open-ended and preserves valid server errors', async () => {
  await expect(
    client([
      '{"type":"workspace.changed","revisionHash":"' +
        'a'.repeat(64) +
        '","changes":[{"path":"a.txt","kind":"destroyed"}]}\n',
    ])
      .watchWorkspace('session')
      .next(),
  ).rejects.toMatchObject({ code: 'INVALID_CONTROL_RESPONSE' });
  await expect(
    Array.fromAsync(client([final + '\n']).watchWorkspace('session')),
  ).rejects.toMatchObject({ code: 'INVALID_CONTROL_RESPONSE' });
  await expect(
    Array.fromAsync(
      client(['{"type":"stream.error","code":"SOURCE_CHANGED","message":"changed"}\n']).events(ref),
    ),
  ).rejects.toMatchObject({ code: 'SOURCE_CHANGED', status: 503 });
});
it('waits on the receipt alone and returns a current controller decision without opening the session', async () => {
  const pending = {
    requestId: 'input',
    sessionId: 'session',
    status: 'QUEUED',
    reason: null,
    runId: null,
    waitingFor: null,
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(pending))
    .mockResolvedValueOnce(Response.json({ ...pending, waitingFor: 'RECONCILIATION' }));
  const api = new HoraeClient({ server: 'http://127.0.0.1', token: 'x'.repeat(32), fetch });
  expect(await api.waitForSubmission('session', 'input')).toMatchObject({
    status: 'QUEUED',
    waitingFor: 'RECONCILIATION',
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    Array(2).fill('http://127.0.0.1/v1/sessions/session/submissions/input'),
  );
  fetch.mockResolvedValueOnce(Response.json({ ...pending, sessionId: 'different' }));
  await expect(api.waitForSubmission('session', 'input')).rejects.toMatchObject({
    code: 'INVALID_CONTROL_RESPONSE',
  });
});

it('aborts a pending receipt wait without cancelling the server run or retrying a request', async () => {
  const controller = new AbortController();
  const fetch = vi.fn(async () => {
    queueMicrotask(() => controller.abort(new Error('detach')));
    return Response.json({
      requestId: 'input',
      sessionId: 'session',
      status: 'QUEUED',
      waitingFor: null,
    });
  });
  const api = new HoraeClient({ server: 'http://127.0.0.1', token: 'x'.repeat(32), fetch });
  await expect(api.waitForSubmission('session', 'input', controller.signal)).rejects.toThrow(
    'detach',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
