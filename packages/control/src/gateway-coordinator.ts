import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  GatewayAdminCommandSchema,
  type GatewayReceipt,
  type GatewayRoute,
} from '../../contracts/src/gateway.js';
import type { WorkflowRunView } from '../../contracts/src/workflow.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { DueGatewayJob } from '../../kernel/src/gateway-authority.js';
import {
  decodeGatewayEvent,
  deliveryRequest,
  deliverGateway,
  gatewayIngress,
  readGatewayCredentials,
  validateGatewayConfig,
} from './gateway-protocol.js';
import { HttpFailure } from './control-http.js';
import { SessionCommands, type SessionControl } from './session-commands.js';
import type { CredentialVault } from './vault.js';

type Client = Pick<KernelClient, 'request' | 'onStopped'>;
const activeRun = new Set(['RUNNING', 'WAITING_APPROVAL', 'PAUSED']);
const activeWorkflow = new Set(['RUNNING', 'PAUSED', 'CANCELLING']);
const transient = new Set([
  'SERVICE_STOPPING',
  'ACTOR_STOPPED',
  'HARNESS_ERROR',
  'BACKPRESSURE',
  'CONTROLLER_UNAVAILABLE',
]);

function code(error: unknown): string {
  const value =
    error instanceof HoraeError ? error.code : error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{1,80}$/u.test(value) ? value : 'GATEWAY_TASK_FAILED';
}

function outputText(value: unknown) {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return text.slice(0, 16384).replace(/[\uD800-\uDBFF]$/u, '') || 'Horae completed the task.';
}

export class GatewayCoordinator {
  private readonly commands: SessionCommands;
  private readonly active = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly unsubscribe: () => void;
  private timer: NodeJS.Timeout | undefined;
  private tick: Promise<void> | undefined;

  constructor(
    private readonly client: Client,
    private readonly vault: CredentialVault,
    control: SessionControl,
    private readonly changed: () => void,
    private readonly transport: typeof fetch = fetch,
  ) {
    this.commands = new SessionCommands(control);
    this.unsubscribe = client.onStopped(() => this.stop());
  }

  start() {
    this.timer = setInterval(() => this.kick(), 300).unref();
    this.kick();
  }

  stop() {
    clearInterval(this.timer);
    this.shutdown.abort();
    this.unsubscribe();
  }

  async drain() {
    await this.tick;
    await Promise.allSettled(this.active.values());
  }

  async admin(raw: unknown): Promise<unknown> {
    const input = GatewayAdminCommandSchema.parse(raw);
    if (input.action !== 'configure') {
      const result = await this.client.request('gateway.admin', input);
      if (input.action === 'retry' || input.action === 'disable') this.kick();
      return result;
    }
    validateGatewayConfig(input.config, input.credentials);
    const credentialRef = await this.vault.put(canonicalJson(input.credentials));
    try {
      return await this.client.request('gateway.admin', {
        action: 'store',
        config: input.config,
        expectedRevision: input.expectedRevision,
        credentialRef,
      });
    } catch (error) {
      if (!transient.has(code(error))) this.vault.remove(credentialRef);
      throw error;
    }
  }

  async ingress(raw: unknown): Promise<unknown> {
    const input = gatewayIngress.parse(raw);
    const bytes = Buffer.from(input.data, 'base64');
    if (bytes.toString('base64') !== input.data)
      throw new HttpFailure(400, 'INVALID_REQUEST', 'Invalid webhook bytes.');
    const route = await this.client.request<GatewayRoute>('gateway.process', {
      action: 'route',
      routeId: input.routeId,
    });
    if (!route.active || !route.source)
      throw new HttpFailure(404, 'GATEWAY_ROUTE_NOT_FOUND', 'Webhook route is unavailable.');
    const credentials = readGatewayCredentials(await this.vault.get(route.credentialRef));
    const decoded = decodeGatewayEvent(route, credentials.signature!, bytes, input.headers);
    if (!('event' in decoded)) return decoded.response;
    const interactionRef =
      route.reply && decoded.token ? await this.vault.put(decoded.token) : null;
    try {
      const accepted = await this.client.request<{ id: string; duplicate: boolean }>(
        'gateway.process',
        {
          action: 'admit',
          routeId: route.id,
          routeRevision: route.revision,
          event: { ...decoded.event, interactionRef },
        },
      );
      if (interactionRef && accepted.duplicate) this.vault.remove(interactionRef);
      this.kick();
      if (route.source.platform === 'discord')
        return route.reply
          ? decoded.response
          : { type: 4, data: { content: 'Horae accepted the task.', flags: 64 } };
      return { ...decoded.response, ...accepted };
    } catch (error) {
      if (interactionRef && !transient.has(code(error))) this.vault.remove(interactionRef);
      if (code(error) === 'GATEWAY_QUEUE_FULL')
        throw new HttpFailure(503, 'GATEWAY_QUEUE_FULL', 'The route queue is full.');
      throw error;
    }
  }

  private kick() {
    if (!this.timer || this.shutdown.signal.aborted || this.tick || this.active.size >= 8) return;
    this.tick = this.pump()
      .catch(() => {})
      .finally(() => {
        this.tick = undefined;
      });
  }

  private async pump() {
    const due = await this.client.request<DueGatewayJob[]>('gateway.process', {
      action: 'pending',
      limit: 24,
    });
    for (const job of due) {
      if (this.shutdown.signal.aborted || this.active.size >= 8) break;
      const id = job.receipt.id;
      if (this.active.has(id)) continue;
      const work = this.run(job)
        .catch(() => {})
        .finally(() => this.active.delete(id));
      this.active.set(id, work);
    }
  }

  private step<T = unknown>(
    receipt: GatewayReceipt,
    action: string,
    fields: Record<string, unknown> = {},
  ) {
    return this.client.request<T>('gateway.process', {
      id: receipt.id,
      expectedRevision: receipt.revision,
      action,
      ...fields,
    });
  }

  private async run({ receipt, route }: DueGatewayJob) {
    try {
      if (receipt.state === 'QUEUED') await this.dispatch(receipt, route);
      else if (receipt.state === 'WATCHING') await this.watch(receipt);
      else await this.deliver(receipt, route);
      this.changed();
    } catch (error) {
      const reason = code(error);
      if (this.shutdown.signal.aborted || reason === 'GATEWAY_RECEIPT_CONFLICT') return;
      if (transient.has(reason) && receipt.state !== 'READY')
        await this.step(receipt, 'defer', { delayMs: 3000 });
      else await this.step(receipt, 'failed', { reason });
      this.changed();
    }
  }

  private async dispatch(receipt: GatewayReceipt, route: GatewayRoute) {
    const trigger = route.trigger!;
    const prompt = receipt.event!.text;
    if (trigger.kind === 'session') {
      const ref = await this.commands.start({
        requestId: receipt.id,
        prompt,
        maxSteps: trigger.maxSteps,
        ...(trigger.modelEntryId ? { modelEntryId: trigger.modelEntryId } : {}),
      });
      await this.step(receipt, 'bind', {
        taskId: ref.sessionId,
        runId: ref.runId,
        workflowId: null,
      });
      return;
    }
    const parameters = trigger.textParameter
      ? { ...trigger.parameters, [trigger.textParameter]: prompt }
      : trigger.parameters;
    const workflow = await this.client.request<WorkflowRunView>('orchestration.workflow', {
      action: 'start',
      input: {
        runId: receipt.id,
        definitionId: trigger.definitionId,
        expectedRevision: trigger.revision,
        parameters,
      },
    });
    await this.step(receipt, 'bind', { taskId: null, runId: null, workflowId: workflow.id });
  }

  private async watch(receipt: GatewayReceipt) {
    if (receipt.workflowId) {
      const { run, result } = await this.client.request<{ run: WorkflowRunView; result: unknown }>(
        'orchestration.workflow',
        { action: 'result', runId: receipt.workflowId },
      );
      if (activeWorkflow.has(run.state)) await this.step(receipt, 'defer', { delayMs: 750 });
      else if (run.state === 'SUCCEEDED')
        await this.step(receipt, 'ready', { output: outputText(result) });
      else await this.step(receipt, 'failed', { reason: 'GATEWAY_WORKFLOW_FAILED' });
      return;
    }
    const result = await this.commands.result(receipt.taskId!, receipt.runId!);
    if (activeRun.has(result.run.outcome)) await this.step(receipt, 'defer', { delayMs: 750 });
    else if (result.run.outcome === 'DELIVERED' || result.run.outcome === 'NEEDS_INPUT')
      await this.step(receipt, 'ready', {
        output: outputText(result.lastMessage?.text ?? result.run.outcome),
      });
    else await this.step(receipt, 'failed', { reason: 'GATEWAY_SESSION_FAILED' });
  }

  private async deliver(receipt: GatewayReceipt, route: GatewayRoute) {
    const interactionRef = receipt.event?.interactionRef;
    const values = readGatewayCredentials(await this.vault.get(route.credentialRef));
    const interaction = interactionRef ? await this.vault.get(interactionRef) : null;
    const request = deliveryRequest(receipt, route, values, interaction);
    if (this.shutdown.signal.aborted) return;
    const released = await this.step<GatewayReceipt>(receipt, 'release');
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]);
    const outcome = await deliverGateway(request, this.transport, signal);
    await this.step(released, 'settle', outcome);
    if (interactionRef && outcome.outcome === 'DELIVERED') this.vault.remove(interactionRef);
  }
}
