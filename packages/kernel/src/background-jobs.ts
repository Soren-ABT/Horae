import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import {
  BACKGROUND_JOB_LIMITS,
  BackgroundJobRecordSchema,
  BACKGROUND_JOB_TERMINAL_STATUSES,
  type BackgroundJobRecord,
  type BackgroundJobStatus,
  type BackgroundJobTail,
} from '../../contracts/src/background-job.js';
import type { Store } from '../../storage/src/index.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const nowIso = (): string => new Date().toISOString();
const TERMINAL = new Set<string>(BACKGROUND_JOB_TERMINAL_STATUSES);

export const BACKGROUND_JOB_KIND = 'background-job';
export const BACKGROUND_JOB_BUDGET_KIND = 'background-job-budget';
/** A job log is a plain append-only file; the record carries no path. */
export const BACKGROUND_JOB_LOG_DIRECTORY = 'jobs';

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export interface BackgroundJobBudget {
  taskId: string;
  /** Unsettled jobs that still hold a slot. */
  jobsReserved: number;
  jobsUsed: number;
  /** Milliseconds reserved by running jobs. */
  timeMsReserved: number;
  timeMsUsed: number;
}

export interface BackgroundJobAdmission {
  taskId: string;
  ownerEpoch: number;
  operationId: string;
  argv: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  at?: string;
}

export interface BackgroundJobSettlement {
  status: Extract<BackgroundJobStatus, 'COMPLETED' | 'FAILED' | 'KILLED'>;
  exitCode?: number | null;
  signal?: string | null;
  reason?: string | null;
  truncated?: boolean;
  /** Measured wall-clock time; null when only the reservation is provable. */
  durationMs?: number | null;
  at?: string;
}

/** A job record is keyed by its operation, so a retried start cannot create a second process. */
export function backgroundJobId(taskId: string, operationId: string): string {
  return 'job-' + digest({ taskId, operationId }).slice(0, 32);
}

// Keep a partial UTF-8 sequence for the next byte-addressed page. Invalid
// binary output elsewhere still uses Node's normal replacement characters.
function completePrefix(bytes: Buffer): number {
  let at = bytes.length - 1;
  while (at >= 0 && bytes.length - at <= 4 && (bytes[at]! & 0xc0) === 0x80) at--;
  if (at < 0) return bytes.length;
  const lead = bytes[at]!;
  if (lead < 0xc2 || lead > 0xf4) return bytes.length;
  const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  return at + width > bytes.length ? at : bytes.length;
}

/**
 * Durable background job identity and settlement.
 *
 * This authority owns the record, the budget reservation and the event trail. It
 * never starts, observes or kills a process: that belongs to the runner. Keeping
 * the split means a test can prove "no settlement was invented" without a
 * process, and a restart can read the record without a launcher.
 *
 * Two rules make the acceptance counterexamples hold:
 *   1. `settledAt` is written only by `settle`, which requires an observed
 *      outcome. A crash therefore leaves `settledAt: null`, and reconciliation
 *      records UNKNOWN instead of guessing an end time or a success.
 *   2. The job's lifecycle is independent of the task's. Nothing here is called
 *      from task stop, cancel, pause or archive; a job outlives its task until a
 *      person stops it or the process ends.
 */
export class JobAuthority {
  constructor(
    private readonly store: Store,
    private readonly options: { now?: () => string; dataDir?: string } = {},
  ) {}

  private get clock(): () => string {
    return this.options.now ?? nowIso;
  }

  get dataDir(): string {
    return this.options.dataDir ?? this.store.dataDir;
  }

  records(taskId: string, limit = 20): BackgroundJobRecord[] {
    return this.store
      .listRecords<unknown>(BACKGROUND_JOB_KIND)
      .map((value) => BackgroundJobRecordSchema.parse(value))
      .filter((record) => record.taskId === taskId)
      .sort((a, b) => {
        const aOpen = TERMINAL.has(a.status) ? 1 : 0;
        const bOpen = TERMINAL.has(b.status) ? 1 : 0;
        if (aOpen !== bOpen) return aOpen - bOpen;
        return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
      })
      .slice(0, limit);
  }

  get(id: string): BackgroundJobRecord {
    const record = this.store.getRecord<unknown>(BACKGROUND_JOB_KIND, id);
    if (!record) fail('BACKGROUND_JOB_NOT_FOUND', 'Background job is missing');
    return BackgroundJobRecordSchema.parse(record);
  }

  /** Every job a task still owns, including the ones it inherits after a restart. */
  pending(taskId?: string, uncertainAlive?: (pid: number) => boolean): BackgroundJobRecord[] {
    return this.store
      .listRecords<unknown>(BACKGROUND_JOB_KIND)
      .map((value) => BackgroundJobRecordSchema.parse(value))
      .filter(
        (record) =>
          (taskId === undefined || record.taskId === taskId) &&
          (record.status === 'RUNNING' ||
            record.status === 'STOPPING' ||
            (record.status === 'UNKNOWN' &&
              record.pid !== null &&
              (record.reason === 'PROCESS_IDENTITY_UNVERIFIED' ||
                record.reason?.startsWith('RUNNER_FAILED:')) &&
              uncertainAlive?.(record.pid))),
      );
  }

  budget(taskId: string): BackgroundJobBudget {
    const stored = this.store.getRecord<BackgroundJobBudget>(BACKGROUND_JOB_BUDGET_KIND, taskId);
    return stored ?? { taskId, jobsReserved: 0, jobsUsed: 0, timeMsReserved: 0, timeMsUsed: 0 };
  }

  private saveBudget(budget: BackgroundJobBudget): void {
    this.store.putRecord(BACKGROUND_JOB_BUDGET_KIND, budget.taskId, budget);
  }

  private save(
    record: BackgroundJobRecord,
    event: string,
    payload: Record<string, unknown>,
  ): BackgroundJobRecord {
    const parsed = BackgroundJobRecordSchema.parse(record);
    this.store.putRecord(BACKGROUND_JOB_KIND, parsed.id, parsed);
    this.store.appendEvent({ taskId: parsed.taskId, type: event, payload });
    return parsed;
  }

  /**
   * Register the intent before a process exists.
   *
   * The transaction reserves a slot and a time bound, and writes the record and
   * `job/registered` together. A crash after this point leaves a job that was
   * supposed to run; that is exactly the fact `reconcile` needs.
   */
  register(input: BackgroundJobAdmission): BackgroundJobRecord {
    return this.registerOnce(input).record;
  }

  /**
   * Register and report whether this call created the record.
   *
   * The caller must only spawn on `created`: a record that already exists may
   * belong to a process from an earlier attempt whose pid was never recorded, and
   * at-most-once dispatch means an unrecorded child is never started again.
   */
  registerOnce(
    input: BackgroundJobAdmission,
    uncertainAlive?: (pid: number) => boolean,
  ): {
    record: BackgroundJobRecord;
    created: boolean;
  } {
    return this.store.transaction(() => {
      const id = backgroundJobId(input.taskId, input.operationId);
      const existing = this.store.getRecord<unknown>(BACKGROUND_JOB_KIND, id);
      const argvHash = digest({ argv: input.argv, cwd: input.cwd });
      if (existing) {
        const record = BackgroundJobRecordSchema.parse(existing);
        if (
          record.taskId !== input.taskId ||
          record.operationId !== input.operationId ||
          record.argvHash !== argvHash ||
          record.timeoutMs !== input.timeoutMs ||
          record.maxOutputBytes !== input.maxOutputBytes
        )
          fail('BACKGROUND_JOB_CONFLICT', 'This operation already identifies a different job');
        return { record, created: false };
      }
      const active = this.pending(input.taskId, uncertainAlive);
      if (active.length >= BACKGROUND_JOB_LIMITS.perTask)
        fail(
          'BACKGROUND_JOB_LIMIT',
          'This task already holds the maximum number of unsettled background jobs',
        );
      const budget = this.budget(input.taskId);
      budget.jobsReserved += 1;
      budget.timeMsReserved += input.timeoutMs;
      this.saveBudget(budget);
      const at = input.at ?? this.clock();
      const record: BackgroundJobRecord = {
        id,
        taskId: input.taskId,
        ownerEpoch: input.ownerEpoch,
        operationId: input.operationId,
        kind: 'host.exec',
        argv: [...input.argv],
        cwd: input.cwd,
        argvHash,
        pid: null,
        status: 'RUNNING',
        exitCode: null,
        signal: null,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        logBytes: 0,
        truncated: false,
        adopted: false,
        stopCause: null,
        reason: null,
        startedAt: at,
        launchedAt: null,
        stopRequestedAt: null,
        settledAt: null,
        adoptedAt: null,
        createdAt: at,
        updatedAt: at,
      };
      return {
        record: this.save(record, 'job/registered', {
          id: record.id,
          taskId: record.taskId,
          operationId: record.operationId,
          argvHash: record.argvHash,
          timeoutMs: record.timeoutMs,
          at,
        }),
        created: true,
      };
    });
  }

  /** Bind the observed process identity. Called once, immediately after launch. */
  launch(id: string, pid: number, at = this.clock()): BackgroundJobRecord {
    return this.store.transaction(() => {
      const record = this.get(id);
      if (record.launchedAt !== null || record.pid !== null) return record;
      if (record.status !== 'RUNNING') return record;
      return this.save({ ...record, pid, launchedAt: at, updatedAt: at }, 'job/started', {
        id,
        pid,
        at,
      });
    });
  }

  /**
   * Ask the process to stop. This is not a settlement: only an observed exit is.
   * Repeated stops are idempotent and never charge the task a second time.
   */
  stop(id: string, cause: string, at = this.clock()): BackgroundJobRecord {
    return this.store.transaction(() => {
      const record = this.get(id);
      if (TERMINAL.has(record.status) || record.status === 'UNKNOWN') return record;
      if (record.status === 'STOPPING') return record;
      return this.save(
        {
          ...record,
          status: 'STOPPING',
          stopRequestedAt: at,
          stopCause: cause.slice(0, 512),
          updatedAt: at,
        },
        'job/stop_requested',
        { id, cause: cause.slice(0, 512), at },
      );
    });
  }

  /**
   * Record the observed end exactly once.
   *
   * A second settlement of the same job returns the existing record without a new
   * event and without touching the budget: cancelling and then collecting the
   * exit is one charge, not two. An UNKNOWN record is never upgraded this way,
   * because nothing proved what happened.
   */
  settle(id: string, outcome: BackgroundJobSettlement): BackgroundJobRecord {
    return this.store.transaction(() => {
      const record = this.get(id);
      if (TERMINAL.has(record.status)) return record;
      if (record.status === 'UNKNOWN')
        fail('BACKGROUND_JOB_UNSETTLED', 'An unsettled job cannot be declared finished');
      const at = outcome.at ?? this.clock();
      const budget = this.budget(record.taskId);
      budget.jobsReserved = Math.max(0, budget.jobsReserved - 1);
      budget.timeMsReserved = Math.max(0, budget.timeMsReserved - record.timeoutMs);
      budget.jobsUsed += 1;
      // A proved exit charges measured time; an unprovable one charges the bound
      // it held, because nothing shows the work stopped sooner.
      const charge =
        typeof outcome.durationMs === 'number' && Number.isFinite(outcome.durationMs)
          ? Math.min(record.timeoutMs, Math.max(0, Math.round(outcome.durationMs)))
          : record.timeoutMs;
      budget.timeMsUsed += charge;
      this.saveBudget(budget);
      const logBytes = Math.max(record.logBytes, this.logSize(record.id));
      return this.save(
        {
          ...record,
          status: outcome.status,
          exitCode: outcome.exitCode ?? null,
          signal: outcome.signal ?? null,
          reason: outcome.reason ? outcome.reason.slice(0, 2_048) : null,
          truncated: outcome.truncated ?? record.truncated,
          logBytes,
          settledAt: at,
          updatedAt: at,
        },
        'job/settled',
        {
          id,
          status: outcome.status,
          exitCode: outcome.exitCode ?? null,
          signal: outcome.signal ?? null,
          reason: outcome.reason ?? null,
          durationMs: outcome.durationMs ?? null,
          chargedMs: charge,
          at,
        },
      );
    });
  }

  /**
   * No settlement could be proved: a restart found no process, or a process
   * disappeared without an observed exit. The job is not finished and no end
   * time is written; the reservation stays held rather than being refunded on
   * a guess.
   */
  orphan(id: string, reason: string, at = this.clock()): BackgroundJobRecord {
    return this.store.transaction(() => {
      const record = this.get(id);
      if (TERMINAL.has(record.status) || record.status === 'UNKNOWN') return record;
      return this.save(
        {
          ...record,
          status: 'UNKNOWN',
          adopted: false,
          reason: reason.slice(0, 2_048),
          updatedAt: at,
        },
        'job/orphaned',
        { id, reason: reason.slice(0, 2_048), at },
      );
    });
  }

  /** A restart that still sees the process keeps RUNNING, marked adopted. */
  adopt(id: string, at = this.clock()): BackgroundJobRecord {
    return this.store.transaction(() => {
      const record = this.get(id);
      if (record.adopted || TERMINAL.has(record.status) || record.status === 'UNKNOWN')
        return record;
      return this.save({ ...record, adopted: true, adoptedAt: at, updatedAt: at }, 'job/adopted', {
        id,
        pid: record.pid,
        at,
      });
    });
  }

  /**
   * Resolve every unsettled job from the previous kernel.
   *
   * A live process keeps RUNNING (adopted); a missing one becomes UNKNOWN. The
   * session-level rule is the same as the compaction lock: only proof advances
   * a state, and a missing settlement is never rendered as success.
   */
  reconcile(input: { alive: (pid: number) => boolean; owned?: (id: string) => boolean }): {
    adopted: BackgroundJobRecord[];
    orphaned: BackgroundJobRecord[];
  } {
    const adopted: BackgroundJobRecord[] = [];
    const orphaned: BackgroundJobRecord[] = [];
    for (const record of this.pending()) {
      if (input.owned?.(record.id)) continue;
      if (record.pid !== null && input.alive(record.pid)) {
        adopted.push(this.adopt(record.id));
        continue;
      }
      orphaned.push(
        this.orphan(
          record.id,
          record.pid === null ? 'NO_PROCESS_IDENTITY' : 'MISSING_SETTLEMENT_AFTER_RESTART',
        ),
      );
    }
    return { adopted, orphaned };
  }

  /** Absolute path of the durable log. The id is validated, never used raw. */
  logPath(id: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(id))
      fail('BACKGROUND_JOB_NOT_FOUND', 'Job id is invalid');
    return join(resolve(this.dataDir), BACKGROUND_JOB_LOG_DIRECTORY, id + '.log');
  }

  /** Create the log file before the process is spawned; its existence is not evidence. */
  prepareLog(id: string): string {
    const directory = join(resolve(this.dataDir), BACKGROUND_JOB_LOG_DIRECTORY);
    fs.mkdirSync(directory, { recursive: true });
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      fail('BACKGROUND_JOB_LOG_UNSAFE', 'The job log directory is not a real directory');
    const path = this.logPath(id);
    this.assertLogPathSafe(path);
    const handle = fs.openSync(path, 'a', 0o600);
    fs.closeSync(handle);
    return path;
  }

  /** A log is a plain file this authority owns; a link could redirect the read or the append. */
  private assertLogPathSafe(path: string): void {
    try {
      const stat = fs.lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile())
        fail('BACKGROUND_JOB_LOG_UNSAFE', 'The job log is not a regular file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  logSize(id: string): number {
    try {
      const stat = fs.lstatSync(this.logPath(id));
      if (stat.isSymbolicLink() || !stat.isFile()) return 0;
      return stat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  }

  /**
   * Read one byte-addressed page of the log.
   *
   * Works before and after a restart because the log is the durable evidence;
   * nothing here consults a live process. Page boundaries leave an incomplete
   * character for the next page. The cursor always counts consumed bytes.
   */
  tail(id: string, options: { offsetBytes?: number; maxBytes?: number } = {}): BackgroundJobTail {
    const record = this.get(id);
    const offset = options.offsetBytes ?? 0;
    const maxBytes = Math.min(
      options.maxBytes ?? BACKGROUND_JOB_LIMITS.tailPageBytes,
      BACKGROUND_JOB_LIMITS.tailMaxBytes,
    );
    let bytes: Buffer;
    let totalBytes: number;
    try {
      this.assertLogPathSafe(this.logPath(id));
      const handle = fs.openSync(this.logPath(id), 'r');
      try {
        const stat = fs.fstatSync(handle);
        if (!stat.isFile()) fail('BACKGROUND_JOB_LOG_UNSAFE', 'The job log is not a regular file');
        totalBytes = stat.size;
        if (offset > totalBytes)
          fail('BACKGROUND_JOB_OFFSET', 'Log offset is outside the retained output');
        const end = Math.min(totalBytes, offset + maxBytes);
        bytes = Buffer.alloc(end - offset);
        let read = 0;
        while (read < bytes.length) {
          const count = fs.readSync(handle, bytes, read, bytes.length - read, offset + read);
          if (count === 0) break;
          read += count;
        }
        bytes = bytes.subarray(0, read);
      } finally {
        fs.closeSync(handle);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return {
        jobId: record.id,
        offsetBytes: 0,
        nextOffsetBytes: null,
        totalBytes: 0,
        content: '',
        integrity: 'MISSING_LOG',
      };
    }
    const more = offset + bytes.length < totalBytes;
    if (more || record.status === 'RUNNING' || record.status === 'STOPPING') {
      const end = completePrefix(bytes);
      if (end === 0 && bytes.length && more)
        fail('BACKGROUND_JOB_PAGE_TOO_SMALL', 'Use at least four bytes for a UTF-8 log page');
      bytes = bytes.subarray(0, end);
    }
    const consumed = offset + bytes.length;
    return {
      jobId: record.id,
      offsetBytes: offset,
      nextOffsetBytes: consumed < totalBytes ? consumed : null,
      totalBytes,
      content: bytes.toString('utf8'),
      integrity: 'OK',
    };
  }
}
