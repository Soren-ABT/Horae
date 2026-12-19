import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HoraeError, ArtifactHashSchema, IdentifierSchema } from '../../contracts/src/index.js';
import {
  ReadSessionMessagesSchema,
  type SessionMessagePage,
} from '../../contracts/src/session-history.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { requireUserSession } from './session-records.js';
import { sessionMessageRows } from './session-public-history.js';

import { HistoricalToolOutcome } from './historical-tool-outcome.js';
const chunkBytes = 65536;
const pageBytes = 512 * 1024;
const positionSchema = z.strictObject({
  sessionId: IdentifierSchema,
  sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  partial: z
    .strictObject({
      id: IdentifierSchema,
      hash: ArtifactHashSchema,
      offset: z.number().int().positive(),
    })
    .optional(),
});
type Position = z.infer<typeof positionSchema>;
function position(token: string, sessionId: string): Position {
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') === token) {
      const parsed = positionSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (parsed.sessionId === sessionId) return parsed;
    }
  } catch {
    /* Invalid cursor data receives the same public response. */
  }
  throw new HoraeError('INVALID_SESSION_CURSOR', 'Invalid public message cursor for this session.');
}
const encode = (value: Position) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function readSessionMessages(
  store: Pick<Store, 'getRecord' | 'db'>,
  artifacts: Pick<ArtifactStore, 'readRange'>,
  raw: unknown,
): SessionMessagePage {
  const { taskId: sessionId, afterSequence, cursor, limit } = ReadSessionMessagesSchema.parse(raw);
  const at = cursor ? position(cursor, sessionId) : undefined;
  const partial = at?.partial;
  const after = at ? at.sequence - Number(!!partial) : (afterSequence ?? -1);
  const { goal, rows } = store.db
    .transaction(() => {
      const { root } = requireUserSession(store, sessionId);
      return {
        goal: after < 0 ? Buffer.from(root.goal) : undefined,
        rows: sessionMessageRows(store, sessionId, Math.max(0, after), limit + 1),
      };
    })
    .deferred();
  if (goal)
    rows.unshift({
      id: sessionId,
      sequence: 0,
      role: 'user',
      artifactHash: createHash('sha256').update(goal).digest('hex'),
    });
  const first = rows[0];
  if (
    partial &&
    (first?.id !== partial.id ||
      first.sequence !== at!.sequence ||
      first.artifactHash !== partial.hash)
  )
    throw new HoraeError('SESSION_HISTORY_CHANGED', 'The continued message has changed.');
  const history = new HistoricalToolOutcome(store, artifacts, sessionId);
  const messages: SessionMessagePage['messages'] = [];
  let nextCursor: string | null = null;
  let responseBytes = 2048; // Envelope, commas and the longest valid continuation token.
  for (const [i, row] of rows.entries()) {
    if (i && rows[i - 1]!.sequence >= row.sequence)
      throw new HoraeError('SESSION_HISTORY_CONFLICT', 'Public message sequences must be unique.');
    if (messages.length === limit) break;
    const offset = i === 0 && partial ? partial.offset : 0;
    let source: { bytes: Buffer; size: number };
    try {
      const replacement = history.message(row);
      const inline = row.sequence === 0 ? goal : replacement ? Buffer.from(replacement) : undefined;
      source = inline
        ? { bytes: inline.subarray(offset, offset + chunkBytes), size: inline.length }
        : artifacts.readRange(row.artifactHash, offset, chunkBytes);
    } catch (error) {
      if (error instanceof Error && error.message === 'INVALID_ARTIFACT_READ_OFFSET')
        throw new HoraeError('INVALID_SESSION_CURSOR', 'Invalid message byte offset.');
      throw error;
    }
    if (offset && offset >= source.size)
      throw new HoraeError('INVALID_SESSION_CURSOR', 'Invalid message byte offset.');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source.bytes, {
        stream: offset + source.bytes.length < source.size,
      });
    } catch {
      throw new HoraeError(
        offset ? 'INVALID_SESSION_CURSOR' : 'SESSION_MESSAGE_ENCODING',
        'Message text must start at a valid UTF-8 boundary.',
      );
    }
    const end = offset + Buffer.byteLength(text);
    const message = {
      id: row.id,
      sequence: row.sequence,
      role: row.role,
      text,
      truncated: offset > 0 || end < source.size,
      byteOffset: offset,
      byteLength: source.size,
    };
    responseBytes += 1 + Buffer.byteLength(JSON.stringify(message));
    if (messages.length && responseBytes > pageBytes) break;
    messages.push(message);
    if (end < source.size) {
      nextCursor = encode({
        sessionId,
        sequence: row.sequence,
        partial: { id: row.id, hash: row.artifactHash, offset: end },
      });
      break;
    }
    nextCursor = i + 1 < rows.length ? encode({ sessionId, sequence: row.sequence }) : null;
  }
  return { sessionId, messages, nextCursor };
}
