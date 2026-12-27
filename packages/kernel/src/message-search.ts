import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  HoraeError,
  IdentifierSchema,
  ArtifactHashSchema,
  TaskSchema,
  OperationSchema,
  canonicalJson,
  type Task,
} from '../../contracts/src/index.js';
import {
  MESSAGE_SEARCH_LIMITS as L,
  QueryUserMessagesInputSchema,
  OpenUserMessageSearchSourceInputSchema,
  type UserMessageSearchPage,
  type UserMessageSearchHit,
  type UserMessageSearchSource,
  type UserMessageSearchSourceView,
} from '../../contracts/src/message-search.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { HistoricalToolOutcome } from './historical-tool-outcome.js';
import { inspectTextToolEnvelope } from '../../contracts/src/text-tool-envelope.js';
import { publicReplyFrame } from '../../contracts/src/public-reply-frame.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import { isInternalMessage } from './report-work-message.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';

const KINDS = new Set(['supplement', 'progress', 'needs_input', 'candidate', 'answer', 'review']);
const MessageSchema = z
  .object({
    id: IdentifierSchema,
    taskId: IdentifierSchema,
    sequence: z.number().int().min(1).max(2000),
    role: z.enum(['user', 'assistant']),
    inputVersion: z.number().int().min(1),
    contractVersion: z.number().int().min(1),
    artifactHash: ArtifactHashSchema,
    operationId: IdentifierSchema.nullable(),
    turnId: IdentifierSchema.nullable(),
    kind: z.string(),
    reasoningWorkUnitId: IdentifierSchema.optional(),
  })
  .passthrough();
type Message = z.infer<typeof MessageSchema>;
type Snapshot = UserMessageSearchPage['snapshot'];
type Input = z.infer<typeof QueryUserMessagesInputSchema>;
interface Source {
  source: UserMessageSearchSource;
  role: 'user' | 'assistant';
  messageKind: UserMessageSearchHit['messageKind'];
  historical: boolean;
}
interface Catalog {
  rootGoal: string;
  records: Array<{ message: Message; operationIdentity: unknown }>;
  maxSequence: number;
}
interface Session {
  input: Omit<Input, 'cursor'>;
  createdAt: number;
  snapshot: Snapshot;
  catalog: Catalog;
  catalogIdentity: string;
  catalogHash: string;
  sources: Source[];
  position: number;
  scannedBytes: number;
  matched: number;
  cacheBytes: number;
  replies: Map<string, UserMessageSearchPage>;
  nextToken: string | null;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
function hash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function bytes(value: unknown): number {
  return Buffer.byteLength(canonicalJson(value), 'utf8');
}
function token(): string {
  return randomBytes(32).toString('hex');
}
function literal(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
}
function snapshot(task: Task): Snapshot {
  return {
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    ownerEpoch: task.ownerEpoch,
    cancelled: task.status === 'CANCELLED',
  };
}

/** Ephemeral, bounded read-only scan cache. Keep one instance for the actor lifetime. */
export class UserMessageSearchAuthority {
  private sessions = new Set<Session>();
  private cursors = new Map<string, Session>();
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private now: () => number = Date.now,
  ) {}

  private authority(taskId: string): { task: Task; goal: string; maxSequence: number } {
    const raw = this.store.getRecord<unknown>('task', taskId);
    const parsed = TaskSchema.safeParse(raw);
    const root = this.store.getRecord<{ taskId: string; goal: string }>('user-root', taskId);
    const state = this.store.getRecord<{ taskId: string; nextMessageSequence: number }>(
      'user-state',
      taskId,
    );
    if (
      !parsed.success ||
      parsed.data.id !== taskId ||
      !root ||
      root.taskId !== taskId ||
      typeof root.goal !== 'string' ||
      root.goal.length > 32768 ||
      !state ||
      state.taskId !== taskId ||
      !Number.isSafeInteger(state.nextMessageSequence) ||
      state.nextMessageSequence < 1 ||
      state.nextMessageSequence > 2001
    )
      fail(
        'MESSAGE_SEARCH_TASK_INVALID',
        'A valid registered user task, root and message state are required',
      );
    if (Buffer.from(root.goal, 'utf8').toString('utf8') !== root.goal)
      fail('MESSAGE_SEARCH_SOURCE_INVALID', 'Root goal is not valid Unicode text');
    return { task: parsed.data, goal: root.goal, maxSequence: state.nextMessageSequence - 1 };
  }
  private messages(
    taskId: string,
    maxSequence: number,
    registeredMaxSequence = maxSequence,
  ): Catalog['records'] {
    let raw: unknown[];
    try {
      raw = this.store.listTaskRecords<unknown>('user-message', taskId, 2001);
    } catch (error) {
      if (error instanceof Error && error.message === 'TASK_RECORD_METADATA_LIMIT')
        fail('MESSAGE_SEARCH_CACHE_LIMIT', 'Search metadata exceeds the bounded cache');
      throw error;
    }
    if (raw.length > 2000)
      fail('MESSAGE_SEARCH_SOURCE_LIMIT', 'Task exceeds the bounded message catalog');
    const sequences = new Set<number>();
    return raw
      .map((record) => {
        const result = MessageSchema.safeParse(record);
        if (!result.success || result.data.taskId !== taskId)
          fail('MESSAGE_SEARCH_SOURCE_INVALID', 'Message metadata is invalid');
        const message = result.data;
        if (
          canonicalJson(this.store.getRecord<Message>('user-message', message.id) ?? null) !==
            canonicalJson(message) ||
          sequences.has(message.sequence)
        )
          fail('MESSAGE_SEARCH_SOURCE_INVALID', 'Message identity or sequence is inconsistent');
        sequences.add(message.sequence);
        if (message.sequence > registeredMaxSequence)
          fail(
            'MESSAGE_SEARCH_SOURCE_INVALID',
            'Message sequence is outside the registered task boundary',
          );
        if (message.sequence > maxSequence) return null;
        let operationIdentity: unknown = null;
        if (message.operationId !== null) {
          const operation = OperationSchema.safeParse(
            this.store.getRecord('operation', message.operationId),
          );
          if (
            !operation.success ||
            operation.data.taskId !== taskId ||
            operation.data.id !== message.operationId
          )
            fail(
              'MESSAGE_SEARCH_SOURCE_INVALID',
              'Message operation is not registered to this task',
            );
          operationIdentity = {
            id: operation.data.id,
            taskId,
            ownerEpoch: operation.data.ownerEpoch,
            authorizationVersion: operation.data.authorizationVersion,
          };
        }
        return { message, operationIdentity };
      })
      .filter((record) => record !== null)
      .sort((a, b) => a.message.sequence - b.message.sequence);
  }
  private historical(message: Message, operationIdentity: unknown, at: Snapshot): boolean {
    const operation = operationIdentity as {
      ownerEpoch: number;
      authorizationVersion: number;
    } | null;
    return (
      at.cancelled ||
      message.inputVersion !== at.inputVersion ||
      message.contractVersion !== at.contractVersion ||
      (operation !== null &&
        (operation.ownerEpoch !== at.ownerEpoch ||
          operation.authorizationVersion !== at.authorizationVersion))
    );
  }
  private eligible(message: Message): boolean {
    return (
      message.reasoningWorkUnitId === undefined &&
      KINDS.has(message.kind) &&
      !isInternalMessage(message, (id) => this.store.getRecord<UserTurnRecord>('user-turn', id))
    );
  }
  private catalog(
    taskId: string,
    goal: string,
    maxSequence: number,
    registeredMaxSequence = maxSequence,
  ): Catalog {
    return {
      rootGoal: goal,
      maxSequence,
      records: this.messages(taskId, maxSequence, registeredMaxSequence),
    };
  }
  private identity(catalog: Catalog): string {
    return canonicalJson(catalog);
  }
  private expire(): void {
    for (const session of this.sessions)
      if (this.now() - session.createdAt >= L.ttlMs) this.remove(session);
  }
  private remove(session: Session): void {
    this.sessions.delete(session);
    for (const [cursor, owner] of this.cursors) if (owner === session) this.cursors.delete(cursor);
  }
  private validate(session: Session): { newer: boolean } {
    const current = this.authority(session.input.taskId);
    if (
      current.maxSequence < session.catalog.maxSequence ||
      this.identity(
        this.catalog(
          session.input.taskId,
          current.goal,
          session.catalog.maxSequence,
          current.maxSequence,
        ),
      ) !== session.catalogIdentity
    )
      fail('MESSAGE_SEARCH_SOURCE_CHANGED', 'Frozen message sources changed; start a new scan');
    return { newer: current.maxSequence > session.catalog.maxSequence };
  }
  private text(
    source: UserMessageSearchSource,
    goal: string,
  ): { text: string; size: number; invalid?: boolean } {
    if (source.kind === 'ROOT_GOAL') {
      const size = Buffer.byteLength(goal, 'utf8');
      if (size > L.rootBytes || hash(goal) !== source.contentHash)
        fail('MESSAGE_SEARCH_SOURCE_CHANGED', 'Root goal no longer matches the exact source');
      return { text: goal, size };
    }
    try {
      const data = this.artifacts.read(source.artifactHash, L.messageBytes);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      const envelope = inspectTextToolEnvelope(text);
      if (envelope || publicReplyFrame(text)) {
        const row = this.store.getRecord<UserMessageRecord>('user-message', source.messageId);
        const history = new HistoricalToolOutcome(this.store, this.artifacts, source.taskId);
        if (row?.taskId === source.taskId && row.artifactHash === source.artifactHash) {
          if (envelope && history.message(row, { hash: source.artifactHash, envelope }))
            return { text: '', size: data.length, invalid: true };
          if (!envelope) {
            const projected = history.message(row);
            if (projected) return { text: projected, size: data.length };
          }
        }
      }
      return { text, size: data.length };
    } catch (error) {
      fail(
        'MESSAGE_SEARCH_SOURCE_UNREADABLE',
        `Cannot read complete registered message: ${error instanceof Error ? error.message : 'invalid source'}`,
      );
    }
  }
  private excerpt(
    text: string,
    matchStart: number,
    matchEnd: number,
  ): { excerpt: string; excerptStart: number } {
    let start = Math.max(0, matchStart - 80);
    if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
    let end = Math.min(text.length, Math.max(matchEnd, matchStart + 160));
    if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
    while (Buffer.byteLength(text.slice(start, end), 'utf8') > L.excerptBytes) {
      if (start < matchStart) start += (text.codePointAt(start) ?? 0) > 65535 ? 2 : 1;
      else {
        end--;
        if (end > start && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
      }
    }
    return { excerpt: text.slice(start, end), excerptStart: start };
  }

  query(raw: unknown): UserMessageSearchPage {
    const input = QueryUserMessagesInputSchema.parse(raw);
    this.expire();
    let session: Session;
    if (input.cursor) {
      const existing = this.cursors.get(input.cursor);
      if (!existing)
        fail(
          'MESSAGE_SEARCH_EXPIRED',
          'Search cursor expired or belongs to a previous actor; start a new scan',
        );
      session = existing;
      const { cursor: _cursor, ...request } = input;
      if (canonicalJson(request) !== canonicalJson(session.input))
        fail(
          'MESSAGE_SEARCH_CURSOR_CONFLICT',
          'Cursor is bound to its original query, filters and page size',
        );
      this.validate(session);
      const replay = session.replies.get(input.cursor);
      if (replay) return structuredClone(replay);
      if (session.nextToken !== input.cursor)
        fail('MESSAGE_SEARCH_CURSOR_CONFLICT', 'Cursor is not the next scan boundary');
    } else {
      if (this.sessions.size >= L.sessions) this.remove(this.sessions.values().next().value!);
      const current = this.authority(input.taskId);
      const at = snapshot(current.task),
        catalog = this.catalog(input.taskId, current.goal, current.maxSequence);
      const { cursor: _cursor, ...request } = input;
      const identity = this.identity(catalog);
      const sources: Source[] = [];
      if (input.role !== 'assistant' && (input.history !== 'current-at-start' || !at.cancelled))
        sources.push({
          source: { kind: 'ROOT_GOAL', taskId: input.taskId, contentHash: hash(current.goal) },
          role: 'user',
          messageKind: 'root_goal',
          historical: at.cancelled,
        });
      for (const { message, operationIdentity } of catalog.records) {
        const historical = this.historical(message, operationIdentity, at);
        if (
          !this.eligible(message) ||
          (input.role !== 'all' && input.role !== message.role) ||
          (input.history === 'current-at-start' && historical)
        )
          continue;
        sources.push({
          source: {
            kind: 'MESSAGE',
            taskId: input.taskId,
            messageId: message.id,
            sequence: message.sequence,
            artifactHash: message.artifactHash,
          },
          role: message.role,
          messageKind: message.kind as Source['messageKind'],
          historical,
        });
      }
      session = {
        input: request,
        createdAt: this.now(),
        snapshot: at,
        catalog,
        catalogIdentity: identity,
        catalogHash: hash(canonicalJson({ version: 1, catalog, snapshot: at, input: request })),
        sources,
        position: 0,
        scannedBytes: 0,
        matched: 0,
        cacheBytes: bytes({ catalog, identity, sources, request }),
        replies: new Map(),
        nextToken: null,
      };
      if (session.cacheBytes > L.sessionBytes)
        fail('MESSAGE_SEARCH_CACHE_LIMIT', 'Search metadata exceeds the bounded cache');
      this.sessions.add(session);
    }
    const { newer } = this.validate(session);
    let position = session.position,
      scannedBytes = session.scannedBytes,
      readBudget = 0,
      processed = 0;
    const items: UserMessageSearchHit[] = [],
      matcher = literal(input.query);
    const page = (): UserMessageSearchPage => ({
      taskId: input.taskId,
      query: input.query,
      role: input.role,
      history: input.history,
      searchScope: 'registered-root-goal-and-public-message-bodies',
      snapshot: session.snapshot,
      catalogHash: session.catalogHash,
      maxSequence: session.catalog.maxSequence,
      totalSources: session.sources.length,
      items,
      scannedSources: position,
      scannedBytes,
      matchedSoFar: session.matched + items.length,
      complete: position === session.sources.length,
      total: position === session.sources.length ? session.matched + items.length : null,
      nextCursor: position === session.sources.length ? null : '0'.repeat(64),
      newerMessagesAvailable: newer,
    });
    while (
      position < session.sources.length &&
      processed < L.sourcesPerCall &&
      items.length < input.limit
    ) {
      const source = session.sources[position]!;
      const reservation = source.source.kind === 'ROOT_GOAL' ? L.rootBytes : L.messageBytes;
      if (readBudget + reservation > L.readBytesPerCall) break;
      const content = this.text(source.source, session.catalog.rootGoal);
      readBudget += reservation;
      const match = !content.invalid && matcher.exec(content.text);
      if (match) {
        const hit: UserMessageSearchHit = {
          source: source.source,
          role: source.role,
          messageKind: source.messageKind,
          historicalAtStart: source.historical,
          ...this.excerpt(content.text, match.index, match.index + match[0].length),
          matchStart: match.index,
          matchEnd: match.index + match[0].length,
          size: content.size,
        };
        items.push(hit);
        // Leave room for the final cumulative counters/complete fields before
        // advancing this source. A deferred hit remains the next scan source.
        if (bytes(page()) + 256 > L.responseBytes) {
          items.pop();
          if (!items.length)
            fail('MESSAGE_SEARCH_RESPONSE_LIMIT', 'One search result exceeds the response limit');
          break;
        }
      }
      scannedBytes += content.size;
      position++;
      processed++;
    }
    const result = page();
    if (!result.complete) result.nextCursor = token();
    if (bytes(result) > L.responseBytes)
      fail('MESSAGE_SEARCH_RESPONSE_LIMIT', 'Search response exceeds the response limit');
    const cacheSize = bytes(result);
    if (session.cacheBytes + cacheSize > L.sessionBytes)
      fail('MESSAGE_SEARCH_CACHE_LIMIT', 'Search replay cache is full; start a new scan');
    session.position = position;
    session.scannedBytes = scannedBytes;
    session.matched = result.matchedSoFar;
    session.cacheBytes += cacheSize;
    if (input.cursor) session.replies.set(input.cursor, structuredClone(result));
    session.nextToken = result.nextCursor;
    if (result.nextCursor) this.cursors.set(result.nextCursor, session);
    return structuredClone(result);
  }

  openSource(raw: unknown): UserMessageSearchSourceView {
    const { source } = OpenUserMessageSearchSourceInputSchema.parse(raw);
    const current = this.authority(source.taskId);
    let historical = current.task.status === 'CANCELLED';
    if (source.kind === 'MESSAGE') {
      const record = this.messages(source.taskId, current.maxSequence).find(
        ({ message }) => message.id === source.messageId,
      );
      if (
        !record ||
        !this.eligible(record.message) ||
        record.message.sequence !== source.sequence ||
        record.message.artifactHash !== source.artifactHash
      )
        fail(
          'MESSAGE_SEARCH_SOURCE_CHANGED',
          'Exact public message is not registered to this task',
        );
      historical = this.historical(
        record.message,
        record.operationIdentity,
        snapshot(current.task),
      );
    }
    const content = this.text(source, current.goal);
    if (content.invalid)
      fail('MESSAGE_SEARCH_SOURCE_CHANGED', 'The response was an unexecuted tool request.');
    const result: UserMessageSearchSourceView = {
      source,
      ...content,
      contentHash: hash(content.text),
      historical,
    };
    if (bytes(result) > L.sourceResponseBytes)
      fail('MESSAGE_SEARCH_RESPONSE_LIMIT', 'Complete source exceeds the preview response limit');
    return result;
  }
}
