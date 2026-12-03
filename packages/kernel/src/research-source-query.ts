import { createHash, randomBytes } from 'node:crypto';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  GetUserResearchSourcesInputSchema,
  type ResearchSourceChoice,
  type UserResearchSourcesPage,
} from '../../contracts/src/research-source-query.js';

export interface ResearchSourceScan {
  items: ResearchSourceChoice[];
  complete: boolean;
  nextOffset: number | null;
  scannedBytes: number;
  unavailable?: Array<{ toolRequestId: string; status: string; reason: string }>;
}
interface Session {
  taskId: string;
  query: string;
  limit: number;
  catalogHash: string;
  createdAt: number;
  nextOffset: number;
  scanComplete: boolean;
  pending: ResearchSourceChoice[];
  seen: Set<string>;
  total: number;
  replies: Map<string, UserResearchSourcesPage>;
}
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Bounded, replayable metadata discovery. A row is a candidate for checking, never a PASS. */
export class ResearchSourceQueryAuthority {
  private sessions = new Map<string, Session>();
  private cursors = new Map<string, { sessionId: string; offset: number }>();
  constructor(
    private readonly snapshot: (taskId: string) => { task: Task; identity: unknown },
    private readonly scan: (task: Task, offset: number, limit: number) => ResearchSourceScan,
  ) {}
  query(raw: unknown): UserResearchSourcesPage {
    const input = GetUserResearchSourcesInputSchema.parse(raw),
      now = Date.now();
    for (const [id, session] of this.sessions)
      if (now - session.createdAt > 300000) this.remove(id);
    const current = this.snapshot(input.taskId),
      catalogHash = hash(current.identity);
    let session: Session,
      sessionId: string,
      offset = 0;
    if (input.cursor) {
      const cursor = this.cursors.get(input.cursor);
      if (!cursor || !this.sessions.has(cursor.sessionId))
        throw new HoraeError(
          'RESEARCH_SOURCE_CURSOR_EXPIRED',
          'Reopen registered source discovery after restart or expiry.',
        );
      sessionId = cursor.sessionId;
      session = this.sessions.get(sessionId)!;
      offset = cursor.offset;
      if (
        session.taskId !== input.taskId ||
        session.query !== input.query ||
        session.limit !== input.limit ||
        session.catalogHash !== catalogHash
      )
        throw new HoraeError(
          'RESEARCH_SOURCE_CURSOR_STALE',
          'Registered read authority changed; reopen source discovery.',
        );
      const replay = session.replies.get(input.cursor);
      if (replay) return structuredClone(replay);
      if (offset !== session.total - session.pending.length)
        throw new HoraeError(
          'RESEARCH_SOURCE_CURSOR_INVALID',
          'Continue source discovery in order.',
        );
    } else {
      while (this.sessions.size >= 4) this.remove(this.sessions.keys().next().value!);
      sessionId = randomBytes(32).toString('hex');
      session = {
        taskId: input.taskId,
        query: input.query,
        limit: input.limit,
        catalogHash,
        createdAt: now,
        nextOffset: 0,
        scanComplete: false,
        pending: [],
        seen: new Set(),
        total: 0,
        replies: new Map(),
      };
      this.sessions.set(sessionId, session);
    }
    let scannedBytes = 0;
    let unavailable: NonNullable<ResearchSourceScan['unavailable']> = [];
    if (!session.pending.length && !session.scanComplete) {
      // One bounded scan per UI request. Empty intermediate pages remain explicitly incomplete.
      const batch = this.scan(current.task, session.nextOffset, 32);
      if (
        !Number.isSafeInteger(batch.scannedBytes) ||
        batch.scannedBytes < 0 ||
        batch.scannedBytes > 8 * 1024 * 1024 ||
        (!batch.complete && (batch.nextOffset === null || batch.nextOffset <= session.nextOffset))
      )
        throw new HoraeError(
          'RESEARCH_SOURCE_SCAN_INVALID',
          'Source discovery did not preserve bounded forward progress.',
        );
      scannedBytes = batch.scannedBytes;
      unavailable = batch.unavailable ?? [];
      const query = session.query.toLocaleLowerCase('en-US');
      for (const item of batch.items) {
        const key = hash(item.source);
        if (session.seen.has(key)) continue;
        session.seen.add(key);
        if (!query || item.label.toLocaleLowerCase('en-US').includes(query)) {
          session.pending.push(item);
          session.total++;
        }
      }
      if (
        session.seen.size > 2000 ||
        Buffer.byteLength(canonicalJson(session.pending)) > 4 * 1024 * 1024
      )
        throw new HoraeError(
          'RESEARCH_SOURCE_LIMIT',
          'Registered source catalog exceeds its session allocation.',
        );
      session.scanComplete = batch.complete;
      session.nextOffset = batch.nextOffset ?? session.nextOffset;
    }
    const items = session.pending.splice(0, input.limit);
    const complete = session.scanComplete && session.pending.length === 0;
    const nextCursor = complete ? null : randomBytes(32).toString('hex');
    if (nextCursor)
      this.cursors.set(nextCursor, { sessionId, offset: session.total - session.pending.length });
    const page: UserResearchSourcesPage = {
      items,
      catalogHash,
      complete,
      total: session.scanComplete ? session.total : null,
      nextCursor,
      scannedBytes,
      unavailableCount: unavailable.length,
      unavailable: unavailable
        .slice(0, 16)
        .map((item) => ({ ...item, reason: item.reason.slice(0, 512) })),
      assurance: 'registered-read-candidates-require-independent-check',
    };
    if (input.cursor) session.replies.set(input.cursor, structuredClone(page));
    return page;
  }
  private remove(id: string): void {
    this.sessions.delete(id);
    for (const [cursor, value] of this.cursors)
      if (value.sessionId === id) this.cursors.delete(cursor);
  }
}
