import {
  MAX_SESSION_EVENT_BYTES,
  SessionStreamEventSchema,
  WorkspaceWatchEventSchema,
  type SessionStreamEvent,
  type WorkspaceWatchEvent,
} from '../../contracts/src/session-stream.js';
import { HoraeApiError, protocolError } from './api-error.js';

type Event = SessionStreamEvent | WorkspaceWatchEvent;

function parseFrame(line: string, stream: 'run' | 'workspace'): Event {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw protocolError('The event frame contains invalid JSON.');
  }
  const schema = stream === 'run' ? SessionStreamEventSchema : WorkspaceWatchEventSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw protocolError('Invalid event frame for this stream.');
  if (parsed.data.type === 'stream.error') {
    throw new HoraeApiError(503, parsed.data.code, parsed.data.message);
  }
  return parsed.data;
}

export async function* readEventStream<T extends Event>(
  response: Response,
  stream: 'run' | 'workspace',
  onReceive?: (event: T, at: number) => void,
  includePreview = true,
): AsyncGenerator<T> {
  const reader = response.body?.getReader();
  if (!reader) throw protocolError('The event stream has no body.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let bytes = 0;
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (bytes || !finished) throw protocolError('The event stream closed unexpectedly.');
        return;
      }
      let offset = 0;
      while (offset < value.length) {
        const newline = value.indexOf(10, offset);
        const end = newline < 0 ? value.length : newline;
        bytes += end - offset;
        if (bytes > MAX_SESSION_EVENT_BYTES)
          throw protocolError('An event frame exceeds the version-one limit.');
        try {
          line += decoder.decode(value.subarray(offset, end), { stream: newline < 0 });
        } catch {
          throw protocolError('The event frame contains invalid UTF-8.');
        }
        if (newline < 0) break;
        const event = parseFrame(line, stream) as T;
        line = '';
        bytes = 0;
        offset = end + 1;
        if (!includePreview && event.type === 'output.preview') continue;
        if (event.type === 'run.status') finished = event.run.outcome !== 'RUNNING';
        onReceive?.(event, performance.timeOrigin + performance.now());
        yield event;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* The connection may have already failed. */
    } finally {
      reader.releaseLock();
    }
  }
}
