import { createHash, randomUUID } from 'node:crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import { z } from 'zod';
import { HoraeError, IdentifierSchema } from '../../../packages/contracts/src/index.js';
import {
  MAX_SESSION_EVENT_BYTES,
  type StartSession,
  type SessionSubmission,
} from '../../../packages/contracts/src/session-api.js';
import type { HoraeClient, RunRef } from '../../../packages/sdk/src/index.js';
import { printForkRequestId } from './session-identity.js';
import {
  printRun,
  submittedRun,
  submitPrintMessage,
  writeFrame,
  type PrintRunOptions,
} from './session-print-run.js';

const userFrame = z.strictObject({
  type: z.literal('user'),
  uuid: IdentifierSchema.optional(),
  session_id: z.union([IdentifierSchema, z.literal('')]).optional(),
  parent_tool_use_id: z.null().optional(),
  message: z.strictObject({
    role: z.literal('user'),
    content: z.union([
      z.string(),
      z.array(z.strictObject({ type: z.literal('text'), text: z.string() })).min(1),
    ]),
  }),
});

function parseUserFrame(line: string) {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new HoraeError('INVALID_INPUT_FRAME', 'The input frame contains invalid JSON.');
  }
  const parsed = userFrame.safeParse(value);
  if (!parsed.success)
    throw new HoraeError(
      'INVALID_INPUT_FRAME',
      'Provide a root user message with string content or text blocks.',
    );
  const content = parsed.data.message.content;
  const prompt =
    typeof content === 'string' ? content : content.map((block) => block.text).join('\n');
  if (!prompt.trim())
    throw new HoraeError('INVALID_INPUT_FRAME', 'The user message contains no text.');
  return { frame: parsed.data, prompt };
}

export async function* readUserFrames(source: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(MAX_SESSION_EVENT_BYTES);
  let bytes = 0;
  function frame() {
    let line: string;
    try {
      line = decoder.decode(buffer.subarray(0, bytes));
    } catch {
      throw new HoraeError('INVALID_INPUT_FRAME', 'The input frame contains invalid UTF-8.');
    }
    return line.trim() ? parseUserFrame(line) : undefined;
  }
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (bytes + end - offset > buffer.length)
        throw new HoraeError('INPUT_FRAME_TOO_LARGE', 'The input frame exceeds 256 KiB.');
      buffer.set(chunk.subarray(offset, end), bytes);
      bytes += end - offset;
      if (newline < 0) break;
      const current = frame();
      bytes = 0;
      offset = end + 1;
      if (current) yield current;
    }
  }
  if (bytes) {
    const current = frame();
    if (current) yield current;
  }
}

type StreamOptions = {
  sessionId: string | undefined;
  start: Omit<StartSession, 'requestId' | 'prompt'>;
  requestId: string | undefined;
  replay: boolean;
  saveSession: ((sessionId: string) => Promise<void>) | undefined;
  fork: ((requestId: string) => Promise<string>) | undefined;
  runOptions: PrintRunOptions;
};

function frameRequestId(uuid: string | undefined, batchId: string | undefined, sequence: number) {
  if (uuid) return uuid;
  if (!batchId) return randomUUID();
  if (sequence === 1) return batchId;
  return (
    'msg-' +
    createHash('sha256')
      .update(JSON.stringify([batchId, sequence]))
      .digest('hex')
  );
}
/** Admit one follow-up while the preceding run streams. The pipe provides backpressure beyond it. */
export async function printInputStream(
  api: HoraeClient,
  input: Readable,
  options: StreamOptions,
  signal: AbortSignal,
) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([lifetime.signal, signal]);
  let sessionId = options.sessionId;
  let count = 0;
  let firstStartId: string | undefined;
  let previous = Promise.resolve();
  let failure: { error: unknown } | undefined;
  let last: Awaited<ReturnType<typeof printRun>> | undefined;
  try {
    for await (const { frame, prompt } of readUserFrames(addAbortSignal(active, input))) {
      const first = count++ === 0;
      const requestId = frameRequestId(frame.uuid, options.requestId, count);
      const expected =
        first && options.fork
          ? (options.start.sessionId ?? printForkRequestId(requestId))
          : (sessionId ?? options.start.sessionId);
      if (expected && frame.session_id && expected !== frame.session_id)
        throw new HoraeError(
          'INPUT_SESSION_MISMATCH',
          'The input frame belongs to a different session.',
        );
      if (first && options.fork) sessionId = await options.fork(requestId);
      let accepted: RunRef | SessionSubmission;
      if (!sessionId || firstStartId === requestId) {
        accepted = await api.start(
          {
            ...options.start,
            requestId,
            prompt,
            sessionId: sessionId ?? options.start.sessionId ?? (frame.session_id || requestId),
          },
          active,
        );
        firstStartId = requestId;
      } else {
        const session = await api.session(sessionId, active);
        accepted = await submitPrintMessage(
          api,
          session,
          {
            requestId,
            prompt: options.runOptions.output
              ? prompt + '\n\n' + options.runOptions.output.instruction
              : prompt,
            maxSteps: options.start.maxSteps,
            retry: !!(frame.uuid || options.requestId),
            queue: true,
          },
          active,
        );
        if (accepted.status === 'REJECTED')
          throw new HoraeError(
            accepted.reason ?? 'SUBMISSION_REJECTED',
            `Submission ${requestId} was rejected.`,
          );
      }
      sessionId = accepted.sessionId;
      if (first) await options.saveSession?.(sessionId);
      if (options.replay)
        await writeFrame(
          {
            type: 'user',
            uuid: requestId,
            session_id: sessionId,
            parent_tool_use_id: null,
            isReplay: true,
            message: frame.message,
          },
          active,
        );
      await previous;
      active.throwIfAborted();
      const monitor = async () => {
        const ref =
          'status' in accepted ? await submittedRun(api, accepted, active, true) : accepted;
        last = await printRun(api, ref, options.runOptions, active, requestId);
      };
      previous = monitor().catch((error: unknown) => {
        failure = { error };
        lifetime.abort(error);
      });
    }
    await previous;
    if (failure) throw failure.error;
    if (!last) throw new HoraeError('EMPTY_INPUT_STREAM', 'Provide at least one user message.');
    if (options.runOptions.format === 'json') await writeFrame(last, active);
    if (last.run.outcome !== 'DELIVERED' && last.run.outcome !== 'NEEDS_INPUT')
      throw new HoraeError(
        last.run.outcome,
        `Run ${last.runId} ended with ${last.run.reason ?? last.run.outcome}.`,
      );
  } catch (error) {
    throw failure?.error ?? error;
  } finally {
    lifetime.abort();
    await previous;
  }
}
