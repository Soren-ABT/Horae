import { once } from 'node:events';
import { HoraeError } from '../../../packages/contracts/src/index.js';
import type {
  SessionInfo,
  SessionRun,
  SessionSubmission,
} from '../../../packages/contracts/src/session-api.js';
import { HoraeApiError, type HoraeClient, type RunRef } from '../../../packages/sdk/src/index.js';
import { publish } from './output-file.js';
import type { structuredOutput } from './structured-output.js';

export interface PrintRunOptions {
  format: 'text' | 'json' | 'stream-json';
  includePreview: boolean;
  after: number;
  output: Awaited<ReturnType<typeof structuredOutput>> | undefined;
  lastMessagePath: string | undefined;
}

export async function writeFrame(value: unknown, signal: AbortSignal) {
  if (!process.stdout.write(JSON.stringify(value) + '\n'))
    await once(process.stdout, 'drain', { signal });
}

export async function submitPrintMessage(
  api: HoraeClient,
  session: SessionInfo,
  input: {
    requestId: string;
    prompt: string;
    maxSteps: number | undefined;
    retry: boolean;
    queue?: boolean;
  },
  signal: AbortSignal,
) {
  const previous = input.retry
    ? await api.submission(session.id, input.requestId, signal).catch((error: unknown) => {
        if (error instanceof HoraeApiError && error.code === 'SUBMISSION_NOT_FOUND') return null;
        throw error;
      })
    : null;
  return api.submit(
    session.id,
    {
      requestId: input.requestId,
      prompt: input.prompt,
      fence: previous?.fence ?? session.fence,
      maxSteps: input.maxSteps ?? previous?.maxSteps ?? session.run?.maxSteps ?? 16,
      ...(input.queue && { intent: 'QUEUE' }),
    },
    signal,
  );
}

export async function submittedRun(
  api: HoraeClient,
  receipt: SessionSubmission,
  signal: AbortSignal,
  wait = false,
): Promise<RunRef> {
  if (wait && (receipt.status === 'RECEIVED' || receipt.status === 'QUEUED'))
    receipt = await api.waitForSubmission(receipt.sessionId, receipt.requestId, signal);
  if (!receipt.runId || receipt.status !== 'APPLIED')
    throw new HoraeError(
      receipt.reason ?? 'SUBMISSION_PENDING',
      `Submission ${receipt.requestId} in session ${receipt.sessionId} has no authorized run (${receipt.waitingFor ?? receipt.status}).`,
    );
  return { sessionId: receipt.sessionId, runId: receipt.runId };
}

export async function printRun(
  api: HoraeClient,
  ref: RunRef,
  options: PrintRunOptions,
  signal: AbortSignal,
  requestId?: string,
) {
  let run: SessionRun | undefined;
  for await (const event of api.events(ref, {
    after: options.after,
    includePreview: options.includePreview,
    signal,
  })) {
    if (options.format === 'stream-json')
      await writeFrame(requestId ? { ...event, ...ref, requestId } : event, signal);
    if (event.type === 'run.status') run = event.run;
  }
  if (!run || run.outcome === 'RUNNING')
    throw new HoraeError('RUN_INCOMPLETE', `Run ${ref.runId} did not reach a final status.`);
  if (!requestId && run.outcome !== 'DELIVERED')
    throw new HoraeError(
      run.outcome,
      `Run ${ref.runId} in session ${ref.sessionId} did not deliver a final result.`,
    );
  const result = await api.result(ref, signal);
  const message = result.lastMessage;
  let structured: { structured_output?: unknown } = {};
  if (result.run.outcome === 'DELIVERED') {
    if (!message || message.truncated)
      throw new HoraeError(
        'FINAL_OUTPUT_UNAVAILABLE',
        'The complete delivered message is unavailable.',
      );
    if (options.output)
      structured = { structured_output: await options.output.validate(message.text) };
    if (options.lastMessagePath) await publish(options.lastMessagePath, message.text);
  }
  const record = { ...ref, ...result, ...structured, ...(requestId && { requestId }) };
  if (options.format === 'stream-json' && requestId)
    await writeFrame({ type: 'result', ...record, user_message_uuids: [requestId] }, signal);
  if (
    options.format === 'text' &&
    message &&
    !message.truncated &&
    !process.stdout.write(message.text + '\n')
  )
    await once(process.stdout, 'drain', { signal });
  return record;
}
