import { PassThrough, Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { MAX_SESSION_EVENT_BYTES } from '../packages/contracts/src/session-stream.js';
import { printInputStream, readUserFrames } from '../apps/cli/src/session-print-input.js';
import { submittedRun } from '../apps/cli/src/session-print-run.js';
import type { SessionSubmission } from '../packages/contracts/src/session-api.js';
import { HoraeClient } from '../packages/sdk/src/index.js';

const message = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const decode = (chunks: Buffer[]) => Array.fromAsync(readUserFrames(Readable.from(chunks)));

it('rechecks the durable receipt when an older controller reports a paused session after applying the input', async () => {
  const queued: SessionSubmission = {
    requestId: 'message',
    sessionId: 'session',
    status: 'QUEUED',
    reason: null,
    runId: null,
    fence: {
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      ownerEpoch: 1,
      runId: 'first',
    },
    maxSteps: 3,
  };
  let reads = 0;
  const api = new HoraeClient({
    server: 'http://127.0.0.1',
    token: 'a'.repeat(32),
    fetch: async (url) => {
      if (String(url).endsWith('/submissions/message')) {
        return Response.json(
          ++reads === 1 ? queued : { ...queued, status: 'APPLIED', runId: 'second' },
        );
      }
      return Response.json({ id: 'session', run: { outcome: 'PAUSED' } });
    },
  });
  await expect(submittedRun(api, queued, new AbortController().signal, true)).resolves.toEqual({
    sessionId: 'session',
    runId: 'second',
  });
  expect(reads).toBe(2);
});

it('reads UTF-8 user messages across byte boundaries, empty lines and a final unterminated line', async () => {
  const first = Buffer.from(JSON.stringify(message('任务完成了吗？')) + '\r\n\n');
  const second = Buffer.from(
    JSON.stringify(
      message([
        { type: 'text', text: 'one' },
        { type: 'text', text: 'two' },
      ]),
    ),
  );
  const chunks = Array.from(first, (byte) => Buffer.of(byte));
  expect((await decode([...chunks, second])).map((item) => item.prompt)).toEqual([
    '任务完成了吗？',
    'one\ntwo',
  ]);
});

it.each([
  Buffer.from('{'),
  Buffer.of(0xf0, 0x9f),
  Buffer.from(JSON.stringify({ ...message('body'), type: 'assistant' })),
  Buffer.from(JSON.stringify({ ...message('body'), parent_tool_use_id: 'subagent-call' })),
  Buffer.from(JSON.stringify(message([{ type: 'image' }]))),
  Buffer.from(JSON.stringify(message(' \n '))),
])('rejects an invalid root text frame', async (frame) => {
  await expect(decode([frame])).rejects.toMatchObject({ code: 'INVALID_INPUT_FRAME' });
});

it('bounds each frame before a line terminator arrives', async () => {
  const input = new PassThrough();
  const result = Array.fromAsync(readUserFrames(input));
  input.write(Buffer.alloc(MAX_SESSION_EVENT_BYTES, 32));
  input.write(Buffer.of(32));
  await expect(result).rejects.toMatchObject({ code: 'INPUT_FRAME_TOO_LARGE' });
  expect(input.destroyed).toBe(true);
});

it('detaches a live empty input pipe on abort and checks a fork destination before creating it', async () => {
  const api = {} as HoraeClient;
  const fork = vi.fn(async () => 'child');
  const options = {
    sessionId: 'parent',
    start: { sessionId: 'child' },
    requestId: undefined,
    replay: false,
    saveSession: undefined,
    fork,
    runOptions: {
      format: 'text' as const,
      includePreview: false,
      after: 0,
      output: undefined,
      lastMessagePath: undefined,
    },
  };
  const controller = new AbortController();
  const input = new PassThrough();
  const pending = printInputStream(api, input, options, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(input.destroyed).toBe(true);
  const wrong = Buffer.from(JSON.stringify({ ...message('hello'), session_id: 'different' }));
  await expect(
    printInputStream(api, Readable.from([wrong]), options, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'INPUT_SESSION_MISMATCH' });
  expect(fork).not.toHaveBeenCalled();
});
