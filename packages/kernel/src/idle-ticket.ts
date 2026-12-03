import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  IdleCapacitySchema,
  IdleTicketCommandSchema,
  type IdleTicket,
} from '../../contracts/src/idle-ticket.js';
import type { UserSubmissionResult } from '../../contracts/src/user-task.js';
import type { Store } from '../../storage/src/index.js';
import {
  pauseForRestart,
  readOrchestrationSession,
  type OrchestrationRun,
  type OrchestrationTasks,
} from './orchestration-session.js';

type Input = z.infer<typeof IdleTicketCommandSchema>;
type Session = ReturnType<typeof readOrchestrationSession>;
type Capacity = z.infer<typeof IdleCapacitySchema>;
const pending = (ticket: IdleTicket) => ticket.state === 'PENDING' || ticket.state === 'READY';
const closed = (session: Session) => ['CANCELLED', 'ACCEPTED'].includes(session.task.status);

function fail(code: string): never {
  throw new HoraeError(code, code);
}

export interface IdleTicketDispatch {
  ticket: IdleTicket;
  run: OrchestrationRun | null;
}

export class IdleTicketAuthority {
  constructor(
    private readonly store: Store,
    private readonly write: <T>(action: () => T) => T,
    private readonly tasks: OrchestrationTasks & {
      userSubmitMessage(input: unknown): UserSubmissionResult;
    },
  ) {}

  private list(taskId?: string): IdleTicket[] {
    const all = taskId
      ? this.store.recordsForTask<IdleTicket>('idle-ticket', taskId)
      : this.store.listRecords<IdleTicket>('idle-ticket');
    return all.sort((a, b) => a.requestedAt - b.requestedAt || a.id.localeCompare(b.id));
  }

  private get(id: string): IdleTicket {
    return this.store.getRecord<IdleTicket>('idle-ticket', id) ?? fail('IDLE_TICKET_NOT_FOUND');
  }

  private save(ticket: IdleTicket): IdleTicket {
    this.store.putRecord('idle-ticket', ticket.id, ticket);
    this.store.appendEvent({
      taskId: ticket.taskId,
      type: 'IdleTicketChanged',
      payload: {
        ticketId: ticket.id,
        revision: ticket.revision,
        state: ticket.state,
        runId: ticket.runId,
        reason: ticket.reason,
      },
    });
    return ticket;
  }

  private transition(ticket: IdleTicket, state: IdleTicket['state'], reason: string | null = null) {
    ticket.state = state;
    ticket.reason = reason;
    ticket.revision++;
    return this.save(ticket);
  }

  manage(raw: unknown): IdleTicket | IdleTicket[] {
    const input = IdleTicketCommandSchema.parse(raw);
    if (input.action === 'list') return this.list(input.taskId);
    if (input.action === 'get') return this.get(input.ticketId);
    if (input.action === 'consume') fail('IDLE_TICKET_DISPATCH_REQUIRED');
    return this.write(() => {
      if (input.action === 'request') return this.request(input);
      const ticket = this.get(input.ticketId);
      if (ticket.revision !== input.expectedRevision) fail('IDLE_TICKET_REVISION_CONFLICT');
      if (!pending(ticket)) fail('IDLE_TICKET_CLOSED');
      return this.transition(ticket, 'CANCELLED', 'USER_CANCELLED');
    });
  }

  private request(input: Extract<Input, { action: 'request' }>) {
    const inputHash = createHash('sha256').update(canonicalJson(input)).digest('hex');
    const old = this.store.getRecord<IdleTicket>('idle-ticket', input.ticketId);
    if (old) {
      if (old.inputHash !== inputHash) fail('IDLE_TICKET_ID_CONFLICT');
      return old;
    }
    const session = readOrchestrationSession(this.store, input.taskId);
    if (closed(session)) fail('TASK_STOPPED');
    if (canonicalJson(session.fence) !== canonicalJson(input.fence)) fail('STALE_IDLE_TICKET');
    if (this.list(input.taskId).some(pending)) fail('IDLE_TICKET_ALREADY_PENDING');
    const now = Date.now();
    return this.save({
      id: input.ticketId,
      taskId: input.taskId,
      revision: 1,
      fence: input.fence,
      state: 'PENDING',
      reason: null,
      autoStart: input.autoStart,
      prompt: input.prompt ?? null,
      maxSteps: input.maxSteps,
      requestedAt: now,
      expiresAt: now + input.waitMs,
      readyUntil: null,
      readyLeaseMs: input.readyLeaseMs,
      runId: null,
      inputHash,
    });
  }

  private available({ capacity, localJobs }: Capacity): number {
    const { active } = this.store.db
      .prepare(
        `
      SELECT COUNT(*) AS active FROM records AS s
      JOIN records AS r ON r.kind='user-run' AND r.id=json_extract(s.json, '$.runId')
      WHERE s.kind='user-state' AND json_extract(r.json, '$.state') IN ('ACTIVE','PAUSING')
    `,
      )
      .get() as { active: number };
    return Math.max(0, capacity - Math.max(active, localJobs));
  }

  private prepare(ticket: IdleTicket, now: number): Session | null {
    if (now >= ticket.expiresAt || (ticket.readyUntil !== null && now >= ticket.readyUntil)) {
      this.transition(ticket, 'EXPIRED', 'TICKET_EXPIRED');
      return null;
    }
    const session = readOrchestrationSession(this.store, ticket.taskId);
    if (closed(session) || canonicalJson(session.fence) !== canonicalJson(ticket.fence)) {
      this.transition(ticket, 'FAILED', 'STALE_IDLE_TICKET');
      return null;
    }
    return session;
  }

  tick(raw: unknown): { offers: IdleTicket[]; recovery: IdleTicket[] } {
    const capacity = IdleCapacitySchema.parse(raw);
    return this.write(() => {
      const now = Date.now();
      const ready: IdleTicket[] = [];
      const waiting: IdleTicket[] = [];
      const recovery: IdleTicket[] = [];
      for (const ticket of this.list()) {
        if (!pending(ticket)) {
          if (ticket.state === 'CONSUMED' && this.recoverable(ticket)) recovery.push(ticket);
          continue;
        }
        const session = this.prepare(ticket, now);
        if (session === null) continue;
        if (ticket.state === 'READY') ready.push(ticket);
        else if (!session.run || session.run.state === 'STOPPED') waiting.push(ticket);
      }
      const slots = Math.max(0, this.available(capacity) - ready.length);
      for (const ticket of waiting.slice(0, slots)) {
        ticket.readyUntil = Math.min(ticket.expiresAt, now + ticket.readyLeaseMs);
        ready.push(this.transition(ticket, 'READY'));
      }
      return { offers: ready.filter((ticket) => ticket.autoStart), recovery };
    });
  }

  consume(raw: unknown): IdleTicketDispatch {
    const input = IdleCapacitySchema.extend({
      ticketId: IdentifierSchema,
      expectedRevision: z.number().int().positive(),
      preflightError: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{1,80}$/u)
        .optional(),
    }).parse(raw);
    return this.write(() => {
      const ticket = this.get(input.ticketId);
      if (ticket.state === 'CONSUMED' && ticket.revision === input.expectedRevision + 1)
        return { ticket, run: this.recoverable(ticket, false) };
      if (ticket.revision !== input.expectedRevision) fail('IDLE_TICKET_REVISION_CONFLICT');
      if (ticket.state !== 'READY') fail('IDLE_TICKET_NOT_READY');
      const session = this.prepare(ticket, Date.now());
      if (!session) return { ticket, run: null };
      if (this.available(input) < 1 || (session.run && session.run.state !== 'STOPPED'))
        fail('IDLE_CAPACITY_BUSY');
      if (input.preflightError)
        return { ticket: this.transition(ticket, 'FAILED', input.preflightError), run: null };
      const run = this.start(ticket, session);
      return { ticket, run };
    });
  }

  private start(ticket: IdleTicket, { task, fence }: Session): OrchestrationRun | null {
    try {
      if (ticket.prompt) {
        const result = this.tasks.userSubmitMessage({
          taskId: ticket.taskId,
          submissionId: 'idle-' + ticket.inputHash,
          message: ticket.prompt,
          intent: 'ADVANCE',
          expectedInputVersion: fence.inputVersion,
          expectedContractVersion: fence.contractVersion,
          expectedAuthorizationVersion: fence.authorizationVersion,
          expectedOwnerEpoch: fence.ownerEpoch,
          expectedRunId: fence.runId,
          runPolicy: { maxSteps: ticket.maxSteps },
        });
        if (!result.receipt.applied?.runId)
          fail(result.receipt.reason ?? 'IDLE_TICKET_START_FAILED');
      } else
        this.tasks.userStart({
          taskId: task.id,
          expectedRevision: task.revision,
          maxSteps: ticket.maxSteps,
        });
      const runId = readOrchestrationSession(this.store, task.id).fence.runId;
      if (!runId || runId === fence.runId) throw new Error('IDLE_TICKET_RUN_REQUIRED');
      ticket.runId = runId;
      this.transition(ticket, 'CONSUMED');
      return { view: this.tasks.view(task.id), runId };
    } catch (error) {
      if (!(error instanceof HoraeError)) throw error;
      this.transition(ticket, 'FAILED', error.code);
      return null;
    }
  }

  private recoverable(ticket: IdleTicket, allowPaused = true): OrchestrationRun | null {
    const { task, run } = readOrchestrationSession(this.store, ticket.taskId);
    if (!run || run.id !== ticket.runId || ['ACCEPTED', 'CANCELLED'].includes(task.status))
      return null;
    if (
      run.state !== 'ACTIVE' &&
      !(
        allowPaused &&
        run.state === 'PAUSED' &&
        run.reason === 'PROCESS_RESTART' &&
        task.stopReason !== 'UNKNOWN_EFFECT_OR_BILL'
      )
    )
      return null;
    return { view: this.tasks.view(task.id), runId: run.id };
  }

  recover(raw: unknown): OrchestrationRun | null {
    const { ticketId, expectedTaskRevision } = z
      .strictObject({
        ticketId: IdentifierSchema,
        expectedTaskRevision: z.number().int().positive(),
      })
      .parse(raw);
    return this.write(() => {
      const ticket = this.get(ticketId);
      const ready = this.recoverable(ticket);
      if (!ready || expectedTaskRevision !== ready.view.task.revision) return null;
      const { task, run } = readOrchestrationSession(this.store, ticket.taskId);
      if (run?.state === 'PAUSED')
        ready.view = this.tasks.userResume({
          taskId: task.id,
          expectedRevision: task.revision,
          runId: ready.runId,
        });
      return ready;
    });
  }

  suspendForShutdown(): string[] {
    return this.write(() => {
      const result = new Set<string>();
      for (const ticket of this.list().reverse()) {
        if (
          result.has(ticket.taskId) ||
          (!pending(ticket) && (ticket.state !== 'CONSUMED' || !this.recoverable(ticket)))
        )
          continue;
        const { task, run } = readOrchestrationSession(this.store, ticket.taskId);
        pauseForRestart(this.store, this.tasks, task, run, ticket.runId === run?.id);
        result.add(task.id);
      }
      return [...result];
    });
  }
}
