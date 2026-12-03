import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/store.js';
import type { WorkflowSchedule } from '../../contracts/src/workflow.js';
import {
  GatewayAdminCommandSchema,
  GatewayConfigSchema,
  GatewayDestinationSchema,
  GatewayEventSchema,
  type GatewayReceipt,
  type GatewayReceiptView,
  type GatewayRoute,
  type GatewayRouteView,
} from '../../contracts/src/gateway.js';
import { Id, Revision } from '../../contracts/src/user-task-shared.js';

const ms = z.number().int().nonnegative();
const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,80}$/u);
const ref = { id: Id, expectedRevision: Revision };
const configure = z.strictObject({
  action: z.literal('store'),
  config: GatewayConfigSchema,
  expectedRevision: Revision.nullable(),
  credentialRef: Id,
});
const admin = z.union([GatewayAdminCommandSchema, configure]);
const processInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('route'), routeId: Id }),
  z.strictObject({
    action: z.literal('admit'),
    routeId: Id,
    routeRevision: Revision,
    event: GatewayEventSchema,
  }),
  z.strictObject({ action: z.literal('pending'), limit: z.number().int().min(1).max(32) }),
  z.strictObject({
    action: z.literal('bind'),
    ...ref,
    taskId: Id.nullable(),
    runId: Id.nullable(),
    workflowId: Id.nullable(),
  }),
  z.strictObject({ action: z.literal('ready'), ...ref, output: z.string().max(16384) }),
  z.strictObject({ action: z.literal('failed'), ...ref, reason: code }),
  z.strictObject({ action: z.literal('defer'), ...ref, delayMs: ms.min(250).max(30_000) }),
  z.strictObject({ action: z.literal('release'), ...ref }),
  z.strictObject({
    action: z.literal('settle'),
    ...ref,
    outcome: z.enum(['DELIVERED', 'FAILED', 'UNKNOWN', 'RETRY']),
    reason: code.nullable(),
    externalId: z.string().min(1).max(256).nullable(),
    delayMs: ms.max(3_600_000).default(0),
  }),
]);
type RouteCommand = z.output<typeof admin>;
type Process = z.output<typeof processInput>;
type Mutation = Extract<Process, { id: string }>;
type Destination = z.infer<typeof GatewayDestinationSchema>;
export type DueGatewayJob = { receipt: GatewayReceipt; route: GatewayRoute };
const RECEIPT = 'gateway-receipt';
const ROUTE = 'gateway-route';
const fail = (code: string): never => {
  throw new HoraeError(code, code);
};
const digest = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');

function routeView({ credentialRef: _credential, ...rest }: GatewayRoute): GatewayRouteView {
  return rest;
}
function receiptView({
  event,
  ownerEpoch: _epoch,
  identityHash: _hash,
  ...rest
}: GatewayReceipt): GatewayReceiptView {
  const author = event
    ? { eventId: event.eventId, userId: event.userId, conversationId: event.conversationId }
    : null;
  return { ...rest, author };
}
function scheduledDestination(platform: 'telegram' | 'slack' | 'discord', id: string): Destination {
  return GatewayDestinationSchema.parse(
    platform === 'telegram' ? { kind: platform, chatId: id } : { kind: platform, channelId: id },
  );
}

export class GatewayAuthority {
  constructor(
    private readonly store: Store,
    private readonly write: <T>(operation: () => T) => T,
    private readonly epoch: number,
  ) {}

  private route(id: string): GatewayRoute {
    return this.store.getRecord<GatewayRoute>(ROUTE, id) ?? fail('GATEWAY_ROUTE_NOT_FOUND');
  }

  private receipts(
    where: string,
    values: unknown[],
    order: string,
    limit: number,
  ): GatewayReceipt[] {
    const rows = this.store.db
      .prepare(
        `SELECT json FROM records WHERE kind='gateway-receipt' AND ${where} ORDER BY ${order} LIMIT ?`,
      )
      .all(...values, limit) as { json: string }[];
    return rows.map(({ json }) => JSON.parse(json) as GatewayReceipt);
  }

  private publish(receipt: GatewayReceipt): GatewayReceipt {
    const sequence = this.store.appendEvent({
      taskId: receipt.taskId,
      type: 'GatewayChanged',
      payload: {
        id: receipt.id,
        routeId: receipt.routeId,
        revision: receipt.revision,
        state: receipt.state,
      },
    });
    if (!receipt.sequence) receipt.sequence = sequence;
    this.store.putRecord(RECEIPT, receipt.id, receipt);
    return receipt;
  }

  private checked(id: string, revision: number): GatewayReceipt {
    const receipt = this.store.getRecord<GatewayReceipt>(RECEIPT, id);
    if (!receipt) return fail('GATEWAY_RECEIPT_NOT_FOUND');
    if (receipt.revision !== revision) return fail('GATEWAY_RECEIPT_CONFLICT');
    return receipt;
  }

  private save(
    receipt: GatewayReceipt,
    state: GatewayReceipt['state'],
    reason: string | null = null,
    delayMs = 0,
  ): GatewayReceipt {
    const now = Date.now();
    return this.publish({
      ...receipt,
      state,
      reason,
      updatedAt: now,
      nextAttemptAt: now + delayMs,
      revision: receipt.revision + 1,
    });
  }

  admin(raw: unknown) {
    const input = admin.parse(raw);
    switch (input.action) {
      case 'list':
        return this.store.listRecords<GatewayRoute>(ROUTE).map(routeView);
      case 'get':
        return routeView(this.route(input.routeId));
      case 'receipts': {
        this.route(input.routeId);
        const receipts = this.receipts(
          "json_extract(json,'$.routeId')=? AND json_extract(json,'$.sequence')>?",
          [input.routeId, input.after],
          "json_extract(json,'$.sequence')",
          input.limit,
        ).map(receiptView);
        return { receipts, next: receipts.at(-1)?.sequence ?? input.after };
      }
      case 'store':
        return this.write(() => this.configure(input));
      case 'disable':
        return this.write(() => {
          const route = this.route(input.routeId);
          if (route.revision !== input.expectedRevision) fail('GATEWAY_ROUTE_CONFLICT');
          const next = {
            ...route,
            active: false,
            revision: route.revision + 1,
            updatedAt: Date.now(),
          };
          this.store.putRecord(ROUTE, route.id, next);
          return routeView(next);
        });
      case 'retry':
        return this.write(() => {
          const receipt = this.checked(input.id, input.expectedRevision);
          this.currentRoute(receipt);
          if (
            !receipt.output ||
            !receipt.destination ||
            (receipt.state !== 'FAILED' &&
              !(receipt.state === 'UNKNOWN' && input.acknowledgeUnknown))
          )
            fail('GATEWAY_RETRY_UNAVAILABLE');
          return receiptView(this.save(receipt, 'READY'));
        });
      default:
        return fail('GATEWAY_CREDENTIAL_REQUIRED');
    }
  }

  private configure(input: Extract<RouteCommand, { action: 'store' }>): GatewayRouteView {
    const { config, credentialRef } = input;
    const previous = this.store.getRecord<GatewayRoute>(ROUTE, config.id);
    if ((previous?.revision ?? null) !== input.expectedRevision) fail('GATEWAY_ROUTE_CONFLICT');
    if (!previous && this.store.listRecords(ROUTE).length >= 64) fail('GATEWAY_ROUTE_LIMIT');
    const schedules = new Set<string>();
    for (const target of config.schedules) {
      if (schedules.has(target.scheduleId)) fail('GATEWAY_DUPLICATE_SCHEDULE');
      if (!this.store.getRecord<WorkflowSchedule>('workflow-schedule', target.scheduleId))
        fail('WORKFLOW_SCHEDULE_NOT_FOUND');
      scheduledDestination(target.destination.platform, target.destination.conversationId);
      schedules.add(target.scheduleId);
    }
    const route = {
      ...config,
      credentialRef,
      revision: (previous?.revision ?? 0) + 1,
      active: true,
      updatedAt: Date.now(),
    };
    this.store.putRecord(ROUTE, route.id, route);
    return routeView(route);
  }

  private currentRoute(receipt: GatewayReceipt) {
    const route = this.route(receipt.routeId);
    if (!route.active || route.revision !== receipt.routeRevision) fail('GATEWAY_ROUTE_REVOKED');
    return route;
  }

  private newReceipt(
    route: GatewayRoute,
    fields: Pick<
      GatewayReceipt,
      'id' | 'identityHash' | 'state' | 'event' | 'scheduleId' | 'workflowId' | 'destination'
    >,
  ) {
    const now = Date.now();
    const receipt: GatewayReceipt = {
      ...fields,
      sequence: 0,
      routeId: route.id,
      routeRevision: route.revision,
      revision: 1,
      taskId: null,
      runId: null,
      output: null,
      externalId: null,
      reason: null,
      attempts: 0,
      nextAttemptAt: now,
      ownerEpoch: null,
      createdAt: now,
      updatedAt: now,
    };
    return this.publish(receipt);
  }

  schedule(scheduleId: string, workflowId: string): void {
    for (const route of this.store
      .listRecords<GatewayRoute>(ROUTE)
      .filter((candidate) => candidate.active)) {
      const target = route.schedules.find((link) => link.scheduleId === scheduleId);
      if (!target) continue;
      const identityHash = digest([route.id, scheduleId, workflowId]);
      const id = 'gateway-' + identityHash;
      if (this.store.getRecord(RECEIPT, id)) continue;
      const { platform, conversationId } = target.destination;
      this.newReceipt(route, {
        id,
        identityHash,
        state: 'WATCHING',
        event: null,
        scheduleId,
        workflowId,
        destination: scheduledDestination(platform, conversationId),
      });
    }
  }

  process(raw: unknown): unknown {
    const input = processInput.parse(raw);
    if (input.action === 'route') return this.route(input.routeId);
    return this.write(() => {
      if (input.action === 'admit') return this.admit(input);
      if (input.action === 'pending') return this.pending(input.limit);
      return this.advance(input);
    });
  }

  private admit(input: Extract<Process, { action: 'admit' }>) {
    const route = this.route(input.routeId);
    const { event } = input;
    if (!route.active || route.revision !== input.routeRevision || !route.source || !route.trigger)
      fail('GATEWAY_ROUTE_REVOKED');
    const priorLimit = 128;
    const id = 'gateway-' + digest([route.id, event.eventId]);
    const { interactionRef: _ref, expiresAt: _expiry, ...identity } = event;
    const identityHash = digest([route.source!.platform, identity]);
    const prior = this.store.getRecord<GatewayReceipt>(RECEIPT, id);
    if (prior) {
      if (prior.identityHash !== identityHash) fail('GATEWAY_EVENT_CONFLICT');
      return { id, duplicate: true };
    }
    const active = this.receipts(
      "json_extract(json,'$.routeId')=? AND json_extract(json,'$.state') IN ('QUEUED','WATCHING','READY','SENDING')",
      [route.id],
      'id',
      priorLimit,
    );
    if (active.length >= priorLimit) fail('GATEWAY_QUEUE_FULL');
    const destination: Destination | null =
      route.reply && route.source!.platform !== 'webhook' ? { kind: 'event' } : null;
    this.newReceipt(route, {
      id,
      identityHash,
      state: 'QUEUED',
      event,
      scheduleId: null,
      workflowId: null,
      destination,
    });
    return { id, duplicate: false };
  }

  private pending(limit: number): DueGatewayJob[] {
    const rows = this.receipts(
      "(json_extract(json,'$.state') IN ('QUEUED','WATCHING','READY') AND json_extract(json,'$.nextAttemptAt')<=?) OR (json_extract(json,'$.state')='SENDING' AND (json_extract(json,'$.ownerEpoch')<>? OR json_extract(json,'$.updatedAt')<?))",
      [Date.now(), this.epoch, Date.now() - 30_000],
      "json_extract(json,'$.nextAttemptAt'),id",
      limit,
    );
    const result: DueGatewayJob[] = [];
    for (const receipt of rows) {
      if (receipt.state === 'SENDING') {
        this.save(receipt, 'UNKNOWN', 'GATEWAY_DELIVERY_INTERRUPTED');
        continue;
      }
      try {
        result.push({ receipt, route: this.currentRoute(receipt) });
      } catch {
        this.save(receipt, 'FAILED', 'GATEWAY_ROUTE_REVOKED');
      }
    }
    return result;
  }

  private advance(input: Mutation) {
    const receipt = this.checked(input.id, input.expectedRevision);
    const { action } = input;
    if (action === 'bind' && receipt.state === 'QUEUED') {
      if (
        (input.taskId && input.runId && !input.workflowId) ||
        (input.workflowId && !input.taskId && !input.runId)
      )
        return this.save(
          { ...receipt, taskId: input.taskId, runId: input.runId, workflowId: input.workflowId },
          'WATCHING',
        );
    }
    if (action === 'ready' && receipt.state === 'WATCHING')
      return this.save(
        { ...receipt, output: input.output },
        receipt.destination ? 'READY' : 'COMPLETE',
      );
    if (action === 'failed' && ['QUEUED', 'WATCHING', 'READY'].includes(receipt.state))
      return this.save(receipt, 'FAILED', input.reason);
    if (action === 'defer' && ['QUEUED', 'WATCHING'].includes(receipt.state))
      return this.save(receipt, receipt.state, receipt.reason, input.delayMs);
    if (action === 'release' && receipt.state === 'READY') {
      this.currentRoute(receipt);
      return this.save(
        { ...receipt, attempts: receipt.attempts + 1, ownerEpoch: this.epoch },
        'SENDING',
      );
    }
    if (action === 'settle' && receipt.state === 'SENDING' && receipt.ownerEpoch === this.epoch) {
      const state =
        input.outcome === 'RETRY' ? (receipt.attempts < 5 ? 'READY' : 'FAILED') : input.outcome;
      return this.save(
        { ...receipt, externalId: input.externalId },
        state,
        input.reason,
        input.delayMs,
      );
    }
    return fail('GATEWAY_STATE_CONFLICT');
  }
}
