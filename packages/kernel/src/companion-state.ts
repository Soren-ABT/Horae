import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HoraeError } from '../../contracts/src/index.js';
import {
  CompanionAdminCommandSchema,
  CompanionDeviceCommandSchema,
  type CompanionTicket,
  type CompanionDevice,
  type CompanionLease,
  type CompanionView,
} from '../../contracts/src/companion.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import {
  type SubmitUserMessageInput,
  type StopUserTaskInputSchema,
  type UserSubmissionResult,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { HistoricalToolOutcome } from './historical-tool-outcome.js';
import { sessionMessageExcerpt, sessionMessageRows } from './session-public-history.js';
import type { z } from 'zod';
import { readSessionInfo } from './session-read.js';
import { readOrchestrationSession } from './orchestration-session.js';

type DeviceCommand = z.output<typeof CompanionDeviceCommandSchema>;
type Stop = z.infer<typeof StopUserTaskInputSchema>;
interface Tasks {
  userSubmitMessage(input: unknown): UserSubmissionResult;
  userStop(input: unknown): TaskView;
  userResume(input: unknown): TaskView;
}
export type CompanionDispatch =
  | { form: 'submit'; input: SubmitUserMessageInput; result: UserSubmissionResult }
  | { form: 'stop'; input: Stop; result: TaskView }
  | { form: 'resume'; runId: string; result: TaskView };

const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function fail(code: string): never {
  throw new HoraeError(code, code);
}

export class CompanionAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly write: <T>(action: () => T) => T,
    private readonly tasks: Tasks,
  ) {}

  private lease(taskId: string): CompanionLease {
    return (
      this.store.getRecord<CompanionLease>('companion-lease', taskId) ?? {
        taskId,
        deviceId: null,
        epoch: 0,
        changedAt: 0,
      }
    );
  }

  private checkedLease(taskId: string, expected: number) {
    const lease = this.lease(taskId);
    if (lease.epoch !== expected) fail('COMPANION_CONTROL_CONFLICT');
    return lease;
  }

  private record(
    taskId: string,
    deviceId: string | null,
    change: 'PAIRED' | 'TICKET_REVOKED' | 'DEVICE_REVOKED' | 'CONTROL_MOVED',
    epoch = this.lease(taskId).epoch,
  ) {
    this.store.appendEvent({
      taskId,
      type: 'CompanionChanged',
      payload: { taskId, deviceId, epoch, change },
    });
  }

  private take(lease: CompanionLease, deviceId: string | null): CompanionLease {
    if (lease.deviceId === deviceId) return lease;
    const next = { ...lease, deviceId, epoch: lease.epoch + 1, changedAt: Date.now() };
    this.store.putRecord('companion-lease', next.taskId, next);
    this.record(next.taskId, deviceId, 'CONTROL_MOVED', next.epoch);
    return next;
  }

  admin(raw: unknown): unknown {
    const input = CompanionAdminCommandSchema.parse(raw);
    const { taskId } = input;
    if (!readSessionInfo(this.store, this.artifacts, { taskId })) fail('SESSION_NOT_FOUND');
    if (input.action === 'list')
      return {
        tickets: this.store.recordsForTask<CompanionTicket>('companion-ticket', taskId),
        devices: this.store.recordsForTask<CompanionDevice>('companion-device', taskId),
        lease: this.lease(taskId),
      };
    return this.write(() => {
      if (input.action === 'pair') {
        const now = Date.now();
        const code = secret();
        const open = this.store
          .recordsForTask<CompanionTicket>('companion-ticket', taskId)
          .filter((ticket) => ticket.state === 'OPEN' && ticket.expiresAt > now);
        if (open.length >= 16) fail('COMPANION_PAIR_LIMIT');
        const ticket: CompanionTicket = {
          id: digest(code),
          taskId,
          access: input.access,
          label: input.label,
          createdAt: now,
          expiresAt: now + input.ticketMs,
          deviceLifetimeMs: input.deviceMs,
          state: 'OPEN',
        };
        this.store.putRecord('companion-ticket', ticket.id, ticket);
        return { code, ticket };
      }
      if (input.action === 'take_local')
        return this.take(this.checkedLease(taskId, input.expectedControlEpoch), null);
      if (input.action === 'revoke_pair') {
        const ticket = this.store.getRecord<CompanionTicket>('companion-ticket', input.ticketId);
        if (ticket?.taskId !== taskId) fail('COMPANION_PAIR_NOT_FOUND');
        if (ticket.state !== 'OPEN') fail('COMPANION_PAIR_CLOSED');
        ticket.state = 'REVOKED';
        this.store.putRecord('companion-ticket', ticket.id, ticket);
        this.record(taskId, null, 'TICKET_REVOKED');
        return ticket;
      }
      const device = this.store.getRecord<CompanionDevice>('companion-device', input.deviceId);
      if (device?.taskId !== taskId) fail('COMPANION_DEVICE_NOT_FOUND');
      if (device.revokedAt !== null) return device;
      device.revokedAt = Date.now();
      this.store.putRecord('companion-device', device.id, device);
      const lease = this.lease(taskId);
      if (lease.deviceId === device.id) this.take(lease, null);
      this.record(taskId, device.id, 'DEVICE_REVOKED');
      return device;
    });
  }

  private redeem(code: string) {
    return this.write(() => {
      const ticket = this.store.getRecord<CompanionTicket>('companion-ticket', digest(code));
      const now = Date.now();
      if (!ticket || ticket.state !== 'OPEN' || ticket.expiresAt <= now)
        fail('COMPANION_PAIR_UNAVAILABLE');
      const active = this.store
        .recordsForTask<CompanionDevice>('companion-device', ticket.taskId)
        .filter((device) => device.revokedAt === null && device.expiresAt > now);
      if (active.length >= 32) fail('COMPANION_DEVICE_LIMIT');
      const token = secret();
      const device: CompanionDevice = {
        id: randomUUID(),
        taskId: ticket.taskId,
        access: ticket.access,
        label: ticket.label,
        createdAt: now,
        expiresAt: now + ticket.deviceLifetimeMs,
        revokedAt: null,
      };
      ticket.state = 'REDEEMED';
      this.store.putRecord('companion-ticket', ticket.id, ticket);
      this.store.putRecord('companion-device', device.id, device);
      this.store.putRecord('companion-token', digest(token), { deviceId: device.id });
      this.record(device.taskId, device.id, 'PAIRED');
      return { token, device };
    });
  }

  private authenticate(secret: string): CompanionDevice {
    const ref = this.store.getRecord<{ deviceId: string }>('companion-token', digest(secret));
    const device = ref
      ? this.store.getRecord<CompanionDevice>('companion-device', ref.deviceId)
      : null;
    if (!device || device.revokedAt !== null || device.expiresAt <= Date.now())
      fail('COMPANION_AUTH_REQUIRED');
    return device;
  }

  private view(device: CompanionDevice, after: number): CompanionView {
    const taskId = device.taskId;
    const session =
      readSessionInfo(this.store, this.artifacts, { taskId }) ?? fail('SESSION_NOT_FOUND');
    const history = new HistoricalToolOutcome(this.store, this.artifacts, taskId);
    const entries = sessionMessageRows(this.store, taskId, after, 33);
    const messages = entries
      .slice(0, 32)
      .map((row) => sessionMessageExcerpt(this.artifacts, row, 4096, history));
    return {
      device,
      lease: this.lease(taskId),
      session,
      messages,
      cursor: messages.at(-1)?.sequence ?? after,
      hasMore: entries.length > messages.length,
    };
  }

  device(raw: unknown): unknown {
    const input = CompanionDeviceCommandSchema.parse(raw);
    if (input.action === 'redeem') return this.redeem(input.code);
    if (input.action === 'view') return this.view(this.authenticate(input.token), input.after);
    return this.write(() => {
      const device = this.authenticate(input.token);
      const lease = this.checkedLease(device.taskId, input.expectedControlEpoch);
      if (device.access !== 'control') fail('COMPANION_READ_ONLY');
      if (input.action === 'take') return this.take(lease, device.id);
      if (lease.deviceId !== device.id) fail('COMPANION_CONTROL_REQUIRED');
      return this.interact(device, input);
    });
  }

  private interact(
    device: CompanionDevice,
    input: Extract<DeviceCommand, { action: 'submit' | 'stop' | 'resume' }>,
  ): CompanionDispatch {
    const { taskId } = device;
    if (input.action === 'submit') {
      const { fence } = input;
      const request: SubmitUserMessageInput = {
        taskId,
        submissionId: 'companion-' + digest(device.id + '\0' + input.requestId),
        message: input.prompt,
        intent: input.intent,
        expectedInputVersion: fence.inputVersion,
        expectedContractVersion: fence.contractVersion,
        expectedAuthorizationVersion: fence.authorizationVersion,
        expectedOwnerEpoch: fence.ownerEpoch,
        expectedRunId: fence.runId,
        runPolicy: { maxSteps: input.maxSteps },
      };
      return { form: 'submit', input: request, result: this.tasks.userSubmitMessage(request) };
    }
    const current = readOrchestrationSession(this.store, taskId);
    if (current.run?.id !== input.runId) fail('STALE_RUN');
    if (input.action === 'stop') {
      const command: Stop = {
        taskId,
        expectedRunId: input.runId,
        expectedOwnerEpoch: input.ownerEpoch,
        action: input.mode,
      };
      return { form: 'stop', input: command, result: this.tasks.userStop(command) };
    }
    return {
      form: 'resume',
      runId: input.runId,
      result: this.tasks.userResume({
        taskId,
        runId: input.runId,
        expectedRevision: input.revision,
      }),
    };
  }
}
