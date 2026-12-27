import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * Bounds for one compaction. Every number is a byte or a count, so a reader can
 * recompute what the model actually saw without re-running the summarizer.
 */
export const COMPACTION_LIMITS = {
  /** Above this, one tool result is shown as head plus tail plus a pointer. */
  toolResultBytes: 32 * 1024,
  /** Head and tail kept by the pruner. */
  headBytes: 12 * 1024,
  tailBytes: 4 * 1024,
  /** Cap for one fact-state summary. */
  summaryBytes: 8 * 1024,
  /** Prompt characters quoted per retired turn. */
  promptChars: 240,
  /** Retired turns described one by one; older ones are counted only. */
  summarizedTurns: 12,
  /** Consecutive summary-provider failures before automatic summaries stop. */
  consecutiveFailures: 3,
  /** How long the breaker stays shut before one more provider attempt is allowed. */
  suspensionMs: 30 * 60 * 1000,
} as const;

export type CompactionLimits = { [Key in keyof typeof COMPACTION_LIMITS]: number };

export type CompactionTrigger = 'PRESSURE' | 'CONTEXT_OVERFLOW' | 'MANUAL';

/** A lock nobody ended is not a finished compaction; only the log can prove it. */
export type CompactionState = 'RUNNING' | 'COMMITTED' | 'FAILED' | 'ORPHANED';

export interface PrunedToolResult {
  content: string;
  pruned: boolean;
  droppedBytes: number;
  ranges: Array<{ offsetBytes: number; lengthBytes: number }>;
  /** Where the complete original still lives; null when nothing retained it. */
  pointer: string | null;
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * Model-facing view of one tool result.
 *
 * Tool results are already recorded artifacts, so pruning never destroys the
 * original: it replaces the middle of a large result with a pointer to the
 * artifact. The pruner is deterministic — no model decides what to keep — so the
 * same result always projects to the same bytes.
 */
export function pruneToolResult(
  content: string,
  options: { artifactHash?: string | null; limits?: Partial<CompactionLimits> } = {},
): PrunedToolResult {
  const limits = { ...COMPACTION_LIMITS, ...(options.limits ?? {}) };
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.byteLength <= limits.toolResultBytes)
    return { content, pruned: false, droppedBytes: 0, ranges: [], pointer: null };
  let middleStart = Math.min(limits.headBytes, Math.floor(bytes.byteLength / 2));
  let middleEnd = bytes.byteLength - Math.min(limits.tailBytes, bytes.byteLength - middleStart);
  while (isContinuationByte(bytes[middleStart])) middleStart--;
  while (isContinuationByte(bytes[middleEnd])) middleEnd++;
  const pointer = options.artifactHash ?? null;
  const note =
    '\n…[result pruned: ' +
    bytes.byteLength +
    ' bytes total; kept the first ' +
    middleStart +
    ' and the last ' +
    (bytes.byteLength - middleEnd) +
    '. ' +
    (pointer
      ? 'The complete result is the recorded artifact ' +
        pointer +
        '; read that range instead of assuming the middle.]\n'
      : 'The middle was not retained; run the same call again before relying on it.]\n');
  return {
    content: bytes.toString('utf8', 0, middleStart) + note + bytes.toString('utf8', middleEnd),
    pruned: true,
    droppedBytes: middleEnd - middleStart,
    ranges: [{ offsetBytes: middleStart, lengthBytes: middleEnd - middleStart }],
    pointer,
  };
}

export interface CompactionObservation {
  callId: string;
  name: string;
  failed: boolean;
  /** Null when the call recorded no artifact (a refused or rejected call). */
  artifactHash: string | null;
  content: string;
}

export interface CompactionTurn {
  seq: number;
  turnId: string;
  operationId: string;
  prompt: string;
  observations: readonly CompactionObservation[];
}

export interface CompactionText {
  provider: string;
  text: string;
  pruned: number;
  omitted: number;
  /** True when the provider was skipped: the text is pointers and counts only. */
  degraded?: boolean;
}

export interface CompactionTodo {
  summary: string;
  nextSteps: string[];
  unresolved: string[];
}

export interface CompactionInput {
  sessionId: string;
  trigger: CompactionTrigger;
  from: number;
  to: number;
  turns: readonly CompactionTurn[];
  /** Structured planning notes from the surviving packet. Never evidence or a grant. */
  todo: CompactionTodo | null;
}

export interface CompactionProvider {
  readonly id: string;
  summarize(input: CompactionInput, limits?: Partial<CompactionLimits>): CompactionText;
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end) + '…';
}

function bytePrefix(value: string, budget: number) {
  const bytes = Buffer.from(value);
  if (bytes.length <= budget) return value;
  let end = Math.max(0, budget);
  while (isContinuationByte(bytes[end])) end--;
  return bytes.toString('utf8', 0, end);
}

/** Reserve space for all three kinds of todo before adding further entries.
 * The exact arrays remain available in the cut's restore record. */
function todoBlock(todo: CompactionTodo, chars: number, budget: number): string {
  const heading = '[proposed next steps from the surviving packet, subject to user instructions]';
  const rows = ['summary: ' + clip(todo.summary, chars)];
  for (let i = 0; i < 32; i++) {
    const next = todo.nextSteps[i],
      open = todo.unresolved[i];
    if (next !== undefined) rows.push('- next: ' + clip(next, chars));
    if (open !== undefined) rows.push('- open: ' + clip(open, chars));
  }
  const count = 1 + todo.nextSteps.length + todo.unresolved.length;
  const more = '\n[… see full todo in restore]';
  const all = [heading, ...rows].join('\n');
  if (rows.length === count && Buffer.byteLength(all) <= budget) return all;
  let remaining = budget - Buffer.byteLength(heading + more);
  if (remaining <= 0) return '';
  const first = 1 + Number(todo.nextSteps.length > 0) + Number(todo.unresolved.length > 0);
  const share = Math.floor(remaining / first) - 1;
  let result = heading;
  for (const row of rows) {
    const entry = Buffer.byteLength(row) <= share ? row : bytePrefix(row, share - 3) + '…';
    const size = 1 + Buffer.byteLength(entry);
    if (size > remaining) break;
    remaining -= size;
    result += '\n' + entry;
  }
  return result + more;
}

/**
 * Fact-state summarizer. It narrates only what is recorded — which turn asked
 * what, which tools ran, which artifacts hold their results — and never copies
 * assistant prose, verdicts or statuses. A summary is therefore structurally
 * incapable of promoting a candidate or an acceptance state: nothing it emits is
 * read as evidence anywhere.
 */
export const deterministicCompactionProvider: CompactionProvider = {
  id: 'deterministic-fact-state-v1',
  summarize(input, overrides) {
    const limits = { ...COMPACTION_LIMITS, ...(overrides ?? {}) };
    const lines: string[] = [
      '[fact-state summary of the retired range — narrative only, never evidence]',
      'Retired turns ' +
        input.from +
        '–' +
        (input.to - 1) +
        ' (' +
        input.turns.length +
        ') of session ' +
        input.sessionId +
        '; trigger ' +
        input.trigger +
        '. Claims, verdicts and statuses stay in the recorded events and receipts, not here.',
    ];
    const header = lines.join('\n');
    const budget = Math.max(0, Math.floor(limits.summaryBytes));
    const available = budget - Buffer.byteLength(header);
    const todo = input.todo
      ? todoBlock(input.todo, limits.promptChars, Math.floor(available / 2))
      : '';
    const footer = todo ? '\n' + todo : '';
    const notice = (count: number) =>
      count ? '\nEarlier ' + count + ' retired turn(s) are recorded by hash only.' : '';
    const kept: string[] = [];
    let remaining = available - Buffer.byteLength(footer);
    let omitted = input.turns.length;
    let pruned = 0;
    // The header, observations and artifact pointers form one indivisible turn.
    // Choose a contiguous recent suffix, then present it in chronological order.
    while (omitted > 0 && kept.length < limits.summarizedTurns) {
      const turn = input.turns[omitted - 1]!;
      const block = ['- turn ' + turn.seq + ': ' + clip(turn.prompt, limits.promptChars)];
      let large = 0;
      for (const observation of turn.observations) {
        const bytes = Buffer.byteLength(observation.content, 'utf8');
        if (bytes > limits.toolResultBytes) large++;
        block.push(
          '  · ' +
            observation.name +
            (observation.failed ? ' (failed)' : '') +
            ' → ' +
            (observation.artifactHash
              ? 'result artifact ' + observation.artifactHash
              : 'no recorded artifact') +
            ' (' +
            bytes +
            ' bytes)',
        );
      }
      const entry = '\n' + block.join('\n');
      const size = Buffer.byteLength(entry);
      if (size + Buffer.byteLength(notice(omitted - 1)) > remaining) break;
      kept.push(entry);
      remaining -= size;
      pruned += large;
      omitted--;
    }
    const text = bytePrefix(header + notice(omitted) + kept.reverse().join('') + footer, budget);
    return { provider: this.id, text, pruned, omitted };
  },
};

export interface CompactionSource {
  id: string;
  kind: string;
  artifactHash: string;
  exposure: string;
  turnId: string | null;
}

export interface CompactionCoverage {
  retainedTurns: number;
  retainedSources: string[];
  discarded: CompactionSource[];
  /** Discarded originals the surviving packet still points at. */
  gaps: string[];
}

export interface CompactionRestore {
  /** Hash of the instruction block the model keeps after the cut. */
  rules: { hash: string; bytes: number };
  packetHash: string;
  /** Horae's cwd analogue: the workspace revision and project snapshot in force. */
  workspace: { revisionHash: string | null; projectSnapshotId: string | null };
  tools: { names: string[]; hash: string };
  todo: CompactionTodo | null;
  /** Content-bearing sources still carried after the cut. */
  originals: number;
}

/**
 * What left the window.
 *
 * A discarded source that the surviving packet still references is a coverage
 * gap, not a silent loss: the model can still name the artifact, and the record
 * says the window no longer carries it.
 */
export function compactionCoverage(input: {
  retainedTurns: number;
  retainedSources: readonly CompactionSource[];
  discarded: readonly CompactionSource[];
  referencedHashes: readonly string[];
}): CompactionCoverage {
  const retained = new Set(input.retainedSources.map((source) => source.id));
  const referenced = new Set(input.referencedHashes);
  return {
    retainedTurns: input.retainedTurns,
    retainedSources: [...retained].sort(),
    discarded: [...input.discarded].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    gaps: input.discarded
      .filter((source) => !retained.has(source.id) && referenced.has(source.artifactHash))
      .map((source) => 'DISCARDED_SOURCE:' + source.id + ':' + source.artifactHash)
      .sort(),
  };
}

/** Everything the model keeps after the cut, restated so a missing piece is visible. */
export function compactionRestore(input: {
  instructions: string;
  packet: Record<string, unknown> | null;
  toolNames: readonly string[];
  retainedSources: readonly CompactionSource[];
}): CompactionRestore {
  const packet = input.packet ?? {};
  // Current root packets spell out the access and trust boundaries. An explicit
  // null on a current packet must not resurrect a legacy value.
  const field = (current: string, legacy: string) =>
    Object.hasOwn(packet, current) ? packet[current] : packet[legacy];
  const workspace = (field('workspaceAccess', 'workspace') ?? {}) as { revisionHash?: unknown };
  const project = (field('projectSnapshotAccess', 'project') ?? {}) as { snapshotId?: unknown };
  const frontier = (field('untrustedFrontierProposal', 'frontier') ?? null) as {
    summary?: unknown;
    nextSteps?: unknown;
    unresolved?: unknown;
  } | null;
  const texts = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  return {
    rules: {
      hash: digest(input.instructions),
      bytes: Buffer.byteLength(input.instructions, 'utf8'),
    },
    packetHash: digest(packet),
    workspace: {
      revisionHash: typeof workspace.revisionHash === 'string' ? workspace.revisionHash : null,
      projectSnapshotId: typeof project.snapshotId === 'string' ? project.snapshotId : null,
    },
    tools: { names: [...input.toolNames].sort(), hash: digest([...input.toolNames].sort()) },
    todo: frontier
      ? {
          summary: typeof frontier.summary === 'string' ? frontier.summary : '',
          nextSteps: texts(frontier.nextSteps),
          unresolved: texts(frontier.unresolved),
        }
      : null,
    originals: input.retainedSources.filter((source) => source.exposure === 'CONTENT').length,
  };
}

/**
 * The text used when the provider is suspended by the breaker or just failed.
 *
 * It still records the range and the artifact pointers, so a fallback cut keeps
 * the log honest instead of pretending no summary was needed.
 */
export function degradedCompactionText(input: CompactionInput, reason: string): CompactionText {
  const observations = input.turns.reduce((total, turn) => total + turn.observations.length, 0);
  return {
    provider: 'degraded-pointer-v1',
    text:
      '[fact-state summary unavailable: ' +
      reason +
      '] The retired range ' +
      input.from +
      '–' +
      (input.to - 1) +
      ' (' +
      input.turns.length +
      ' turns, ' +
      observations +
      ' observations) is recorded by artifact pointers only; the evidence ledger is unchanged.',
    pruned: 0,
    omitted: input.turns.length,
    degraded: true,
  };
}

export interface CompactionOutcome {
  summary: CompactionText;
  coverage: CompactionCoverage;
  restore: CompactionRestore;
}

export interface CompactionRecord {
  id: string;
  sessionId: string;
  taskId: string | null;
  consumerKey: string;
  trigger: CompactionTrigger;
  state: CompactionState;
  /** The only surface operation compaction performs: replace a range, never append evidence. */
  surfaceOp: 'REPLACE';
  /** Session revision the lock was taken at; the cut is only provable against it. */
  baseRevision: number;
  from: number;
  to: number;
  shadowedSeqs: number[];
  shadowedTurnIds: string[];
  startedAt: number;
  finishedAt?: number;
  /** Null when the degraded fallback produced the text instead of the provider. */
  provider: string | null;
  summaryHash?: string;
  /** The recorded cut view (retired turns plus what survived), when one was written. */
  artifactHash?: string;
  /** True only when the log proves the cut landed in the session. */
  applied: boolean;
  recovered?: 'APPLIED_AFTER_CRASH';
  failure?: string;
}

export interface CompactionBreaker {
  sessionId: string;
  consecutive: number;
  suspended: boolean;
  /** When the breaker last shut; the cooldown is measured from here. */
  suspendedAt?: number;
  lastFailure?: string;
  updatedAt: number;
}

/**
 * The compaction seam: a lock bracket around one cut, plus the ledger that says
 * whether it landed.
 *
 * Order is load-bearing. begin writes a RUNNING lock before the session moves;
 * end marks it COMMITTED only after the session record carries the new
 * activeStart. A crash anywhere in between leaves a RUNNING lock, and reconcile
 * decides what happened by comparing the lock with the session — never by
 * trusting the lock on its own.
 */
export class CompactionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}

  records(sessionId: string): CompactionRecord[] {
    return this.store
      .listRecords<CompactionRecord>('context-compaction')
      .filter((record) => record.sessionId === sessionId && record.surfaceOp === 'REPLACE');
  }

  get(id: string): CompactionRecord | null {
    return this.store.getRecord<CompactionRecord>('context-compaction', id) ?? null;
  }

  private put(record: CompactionRecord): CompactionRecord {
    this.store.putRecord('context-compaction', record.id, record);
    return record;
  }

  begin(input: {
    sessionId: string;
    taskId: string | null;
    consumerKey: string;
    trigger: CompactionTrigger;
    baseRevision: number;
    from: number;
    to: number;
    shadowed: ReadonlyArray<{ seq: number; turnId: string }>;
  }): CompactionRecord {
    const startedAt = Date.now();
    const record = this.put({
      id:
        'compaction-' +
        digest({
          sessionId: input.sessionId,
          from: input.from,
          to: input.to,
          baseRevision: input.baseRevision,
          startedAt,
          nonce: randomUUID(),
        }).slice(0, 32),
      sessionId: input.sessionId,
      taskId: input.taskId,
      consumerKey: input.consumerKey,
      trigger: input.trigger,
      state: 'RUNNING',
      surfaceOp: 'REPLACE',
      baseRevision: input.baseRevision,
      from: input.from,
      to: input.to,
      shadowedSeqs: input.shadowed.map((turn) => turn.seq),
      shadowedTurnIds: input.shadowed.map((turn) => turn.turnId),
      startedAt,
      provider: null,
      applied: false,
    });
    this.store.appendEvent({
      taskId: record.taskId,
      type: 'compaction/start',
      payload: {
        id: record.id,
        sessionId: record.sessionId,
        trigger: record.trigger,
        from: record.from,
        to: record.to,
        baseRevision: record.baseRevision,
        shadowedSeqs: record.shadowedSeqs,
      },
    });
    return record;
  }

  summary(record: CompactionRecord, outcome: CompactionOutcome): CompactionRecord {
    const artifact = this.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'context-compaction-summary',
        id: record.id,
        sessionId: record.sessionId,
        trigger: record.trigger,
        surfaceOp: record.surfaceOp,
        shadowedSeqs: record.shadowedSeqs,
        ...outcome,
      }),
    );
    const next = this.put({
      ...record,
      summaryHash: artifact.hash,
      // A degraded text proves nothing about the provider's health.
      provider: outcome.summary.degraded ? null : outcome.summary.provider,
    });
    this.store.appendEvent({
      taskId: record.taskId,
      type: 'compaction/summary',
      payload: {
        id: record.id,
        summaryHash: artifact.hash,
        provider: outcome.summary.provider,
        surfaceOp: record.surfaceOp,
        pruned: outcome.summary.pruned,
        omitted: outcome.summary.omitted,
        gaps: outcome.coverage.gaps,
        restore: {
          rules: outcome.restore.rules.hash,
          tools: outcome.restore.tools.hash,
          todo: outcome.restore.todo,
          originals: outcome.restore.originals,
        },
      },
    });
    return next;
  }

  /** Attach the evidence view the cut produced. Does not move the lock. */
  view(record: CompactionRecord, artifactHash: string): CompactionRecord {
    return this.put({ ...record, artifactHash });
  }

  end(record: CompactionRecord): CompactionRecord {
    const finished = this.put({
      ...record,
      state: 'COMMITTED',
      applied: true,
      finishedAt: Date.now(),
    });
    this.store.appendEvent({
      taskId: record.taskId,
      type: 'compaction/end',
      payload: {
        id: record.id,
        state: 'COMMITTED',
        from: record.from,
        to: record.to,
        provider: record.provider,
        summaryHash: record.summaryHash,
      },
    });
    // Only a summary the provider produced proves the seam healthy again.
    if (record.provider) this.breaker(record.sessionId, { reset: true });
    return finished;
  }

  /** The attempt failed. A fallback may still cut, and that cut does not reset the breaker. */
  failed(record: CompactionRecord, reason: string): CompactionRecord {
    const failed = this.put({
      ...record,
      state: 'FAILED',
      applied: false,
      failure: reason.slice(0, 500),
      finishedAt: Date.now(),
    });
    this.store.appendEvent({
      taskId: record.taskId,
      type: 'compaction/end',
      payload: { id: record.id, state: 'FAILED', reason: failed.failure },
    });
    this.breaker(record.sessionId, { failure: failed.failure ?? reason.slice(0, 500) });
    return failed;
  }

  breakerState(sessionId: string): CompactionBreaker {
    return (
      this.store.getRecord<CompactionBreaker>('compaction-breaker', sessionId) ?? {
        sessionId,
        consecutive: 0,
        suspended: false,
        updatedAt: 0,
      }
    );
  }

  /**
   * True once summaries keep failing: stop asking on every turn, keep cutting.
   *
   * The suspension expires, so a provider that comes back is retried instead of
   * leaving the session permanently without summaries.
   */
  autoSuspended(sessionId: string): boolean {
    const state = this.breakerState(sessionId);
    if (!state.suspended) return false;
    return Date.now() - (state.suspendedAt ?? 0) < COMPACTION_LIMITS.suspensionMs;
  }

  private breaker(sessionId: string, change: { reset?: true; failure?: string }): void {
    const current = this.breakerState(sessionId);
    const consecutive = change.reset ? 0 : current.consecutive + 1;
    const suspended = !change.reset && consecutive >= COMPACTION_LIMITS.consecutiveFailures;
    this.store.putRecord('compaction-breaker', sessionId, {
      sessionId,
      consecutive,
      suspended,
      ...(change.failure ? { lastFailure: change.failure } : {}),
      ...(suspended ? { suspendedAt: Date.now() } : {}),
      updatedAt: Date.now(),
    } satisfies CompactionBreaker);
  }

  /**
   * Resolve locks left behind by a crash.
   *
   * A RUNNING lock is completed only when the session itself proves the cut
   * landed (activeStart === to and the revision moved past the lock). Anything
   * else is an orphan: the range is still live and the next attempt must cut
   * again. Nothing here writes to the session.
   */
  reconcile(input: { sessionId: string; revision: number; activeStart: number }): {
    recovered: CompactionRecord[];
    orphaned: CompactionRecord[];
  } {
    const recovered: CompactionRecord[] = [];
    const orphaned: CompactionRecord[] = [];
    for (const record of this.records(input.sessionId)) {
      if (record.state !== 'RUNNING') continue;
      if (record.to === input.activeStart && input.revision > record.baseRevision) {
        recovered.push(
          this.put({
            ...record,
            state: 'COMMITTED',
            applied: true,
            recovered: 'APPLIED_AFTER_CRASH',
            finishedAt: Date.now(),
          }),
        );
        this.store.appendEvent({
          taskId: record.taskId,
          type: 'compaction/end',
          payload: {
            id: record.id,
            state: 'COMMITTED',
            recovered: 'APPLIED_AFTER_CRASH',
            from: record.from,
            to: record.to,
          },
        });
        continue;
      }
      orphaned.push(
        this.put({
          ...record,
          state: 'ORPHANED',
          applied: false,
          failure: 'ORPHANED_LOCK_NOT_APPLIED',
          finishedAt: Date.now(),
        }),
      );
      this.store.appendEvent({
        taskId: record.taskId,
        type: 'compaction/orphaned',
        payload: {
          id: record.id,
          from: record.from,
          to: record.to,
          baseRevision: record.baseRevision,
          sessionRevision: input.revision,
          activeStart: input.activeStart,
        },
      });
    }
    return { recovered, orphaned };
  }
}
