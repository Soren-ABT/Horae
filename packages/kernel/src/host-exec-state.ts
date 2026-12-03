import { createHash } from 'node:crypto';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import {
  HostExecRecordSchema,
  type HostExecRecord,
  type HostExecStatus,
} from '../../contracts/src/host-exec.js';
import type { Store } from '../../storage/src/index.js';

export const HOST_EXEC_KIND = 'host-exec';

/**
 * Terminal states never move again; only UNKNOWN can be reconciled.
 *
 * ADMITTED may go straight to UNKNOWN: a crash between "record the intent" and
 * "prove the process started" leaves a record whose process identity cannot be
 * established. Requiring RUNNING first meant start-up reconciliation threw
 * HOST_EXEC_TRANSITION, which the caller swallowed, so the record stayed
 * ADMITTED forever and the panel polled it indefinitely.
 */
const TRANSITIONS: Readonly<Record<HostExecStatus, readonly HostExecStatus[]>> = {
  ADMITTED: ['RUNNING', 'CANCELLED', 'UNKNOWN'],
  RUNNING: ['EXITED', 'FAILED', 'CANCELLED', 'UNKNOWN'],
  UNKNOWN: ['EXITED', 'FAILED', 'CANCELLED'],
  EXITED: [],
  FAILED: [],
  CANCELLED: [],
};

export interface HostExecAdmission {
  taskId: string;
  ownerEpoch: number;
  operationId: string;
  argv: readonly string[];
  cwd: string;
  at: string;
}

export interface HostExecOutcome {
  status: Extract<HostExecStatus, 'EXITED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN'>;
  exitCode?: number | null;
  signal?: string | null;
  stdoutArtifact?: string | null;
  stderrArtifact?: string | null;
  truncated?: boolean;
  bytes?: number;
  reason?: string | null;
  at: string;
}

function argvHash(argv: readonly string[], cwd: string): string {
  return createHash('sha256').update(canonicalJson({ argv, cwd })).digest('hex');
}

/**
 * Durable state machine for host command execution. It records intent before a
 * process exists and never lets a late observation overwrite a terminal fact.
 */
export class HostExecAuthority {
  constructor(private readonly store: Store) {}

  list(taskId: string, limit = 20): HostExecRecord[] {
    return this.store
      .listTaskRecords<unknown>(HOST_EXEC_KIND, taskId, limit)
      .map((value) => HostExecRecordSchema.parse(value));
  }

  get(id: string): HostExecRecord {
    const record = this.store.getRecord<unknown>(HOST_EXEC_KIND, id);
    if (!record) throw new HoraeError('HOST_EXEC_NOT_FOUND', 'Host execution record is missing');
    return HostExecRecordSchema.parse(record);
  }

  /**
   * Records that are still in flight.
   *
   * At start-up these are orphans from a previous process; on revoke they are the
   * commands that must be stopped. Both callers need the whole kind, not one task.
   */
  pending(): HostExecRecord[] {
    return this.store
      .listRecords<unknown>(HOST_EXEC_KIND)
      .map((value) => HostExecRecordSchema.parse(value))
      .filter((record) => record.status === 'ADMITTED' || record.status === 'RUNNING');
  }

  admit(admission: HostExecAdmission): HostExecRecord {
    if (!admission.argv.length)
      throw new HoraeError('HOST_EXEC_INVALID_CALL', 'A host command needs arguments');
    return this.store.transaction(() => {
      const id = `host-${admission.operationId}`;
      const existing = this.store.getRecord<unknown>(HOST_EXEC_KIND, id);
      if (existing) return HostExecRecordSchema.parse(existing);
      const record: HostExecRecord = {
        id,
        taskId: admission.taskId,
        ownerEpoch: admission.ownerEpoch,
        operationId: admission.operationId,
        argvHash: argvHash(admission.argv, admission.cwd),
        argv: [...admission.argv],
        cwd: admission.cwd,
        status: 'ADMITTED',
        exitCode: null,
        signal: null,
        stdoutArtifact: null,
        stderrArtifact: null,
        truncated: false,
        bytes: 0,
        startedAt: null,
        endedAt: null,
        reason: null,
        createdAt: admission.at,
        updatedAt: admission.at,
      };
      this.store.putRecord(HOST_EXEC_KIND, id, record);
      return record;
    });
  }

  start(id: string, at: string, status: 'RUNNING' = 'RUNNING'): HostExecRecord {
    return this.transition(id, status, (record) => ({ ...record, startedAt: at, updatedAt: at }));
  }

  finish(id: string, outcome: HostExecOutcome): HostExecRecord {
    return this.transition(id, outcome.status, (record) => ({
      ...record,
      exitCode: outcome.exitCode ?? null,
      signal: outcome.signal ?? null,
      stdoutArtifact: outcome.stdoutArtifact ?? null,
      stderrArtifact: outcome.stderrArtifact ?? null,
      truncated: outcome.truncated ?? false,
      bytes: outcome.bytes ?? 0,
      reason: outcome.reason ?? null,
      endedAt: outcome.at,
      updatedAt: outcome.at,
    }));
  }

  cancel(id: string, at: string, reason: string | null = null): HostExecRecord {
    return this.finish(id, { status: 'CANCELLED', reason, at });
  }

  /** A restart that cannot prove the process identity leaves an explicit UNKNOWN. */
  markUnknown(id: string, at: string, reason: string): HostExecRecord {
    return this.finish(id, { status: 'UNKNOWN', reason, at });
  }

  private transition(
    id: string,
    next: HostExecStatus,
    apply: (record: HostExecRecord) => HostExecRecord,
  ): HostExecRecord {
    return this.store.transaction(() => {
      const current = this.get(id);
      const allowed = TRANSITIONS[current.status];
      if (!allowed.includes(next))
        throw new HoraeError(
          'HOST_EXEC_TRANSITION',
          `Cannot move host execution from ${current.status} to ${next}`,
          { from: current.status, to: next },
        );
      const updated = HostExecRecordSchema.parse(apply({ ...current, status: next }));
      this.store.putRecord(HOST_EXEC_KIND, id, updated);
      return updated;
    });
  }
}
