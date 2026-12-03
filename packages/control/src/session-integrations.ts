import { HoraeError } from '../../contracts/src/index.js';
import {
  CompanionAdminCommandSchema,
  CompanionDeviceCommandSchema,
  type CompanionView,
} from '../../contracts/src/companion.js';
import type {
  UserSubmissionResult,
  SubmitUserMessageInput,
  UserTaskView,
  StopUserTaskInputSchema,
} from '../../contracts/src/user-task.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { CompanionDispatch } from '../../kernel/src/companion-state.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { z } from 'zod';
import { HistoryCoordinator } from './history-coordinator.js';
import { sessionSubmissionFromReceipt } from '../../contracts/src/session-api.js';
import type { SessionControl } from './session-commands.js';
import type { CredentialVault } from './vault.js';
import { GatewayCoordinator } from './gateway-coordinator.js';
import { LocationCoordinator } from './location-coordinator.js';
import type { ExecutionBackend } from '../../kernel/src/execution-runner.js';
import type { RuntimePorts } from '../../execution/src/named-runtime.js';

const methods = new Set([
  'desktop.history',
  'desktop.companionAdmin',
  'desktop.companionDevice',
  'desktop.gatewayAdmin',
  'desktop.gatewayIngress',
  'desktop.executionLocation',
]);
interface Ports {
  client: Pick<KernelClient, 'request' | 'onStopped'>;
  desktop: SessionControl;
  vault: CredentialVault;
  background: boolean;
  gatewayFetch: typeof fetch | undefined;
  executionBackend: ExecutionBackend | undefined;
  locationRuntime: Pick<RuntimePorts, 'native' | 'cloud'> | undefined;
  preflight(current: UserTaskView): Promise<void>;
  afterSubmit(input: SubmitUserMessageInput, result: UserSubmissionResult): Promise<void>;
  afterStop(input: z.infer<typeof StopUserTaskInputSchema>, view: TaskView): void;
  launch(view: TaskView, runId: string): void;
  changed(): void;
}

export class SessionIntegrations {
  static owns(method: string): boolean {
    return methods.has(method);
  }
  private readonly history: HistoryCoordinator;
  private readonly gateway: GatewayCoordinator;
  readonly locations: LocationCoordinator;
  constructor(
    dataDir: string,
    private readonly ports: Ports,
  ) {
    this.history = new HistoryCoordinator(dataDir, ports.client, ports.changed);
    this.gateway = new GatewayCoordinator(
      ports.client,
      ports.vault,
      ports.desktop,
      ports.changed,
      ports.gatewayFetch,
    );
    this.locations = new LocationCoordinator(
      dataDir,
      ports.client,
      ports.vault,
      ports.changed,
      ports.executionBackend,
      ports.locationRuntime,
    );
    ports.client.onStopped(() => void this.locations.close());
    if (ports.background) this.gateway.start();
  }
  stop() {
    this.gateway.stop();
  }
  drain() {
    return this.gateway.drain();
  }

  handle(method: string, raw: unknown): Promise<unknown> | boolean {
    if (method === 'desktop.history') return this.history.handle(raw);
    if (method === 'desktop.gatewayAdmin') return this.gateway.admin(raw);
    if (method === 'desktop.gatewayIngress') return this.gateway.ingress(raw);
    if (method === 'desktop.executionLocation') return this.locations.handle(raw);
    if (method === 'desktop.companionAdmin')
      return this.ports.client.request('companion.admin', CompanionAdminCommandSchema.parse(raw));
    return this.companion(raw);
  }

  private async companion(raw: unknown): Promise<unknown> {
    const input = CompanionDeviceCommandSchema.parse(raw);
    const { client } = this.ports;
    if (input.action === 'redeem' || input.action === 'view' || input.action === 'take')
      return client.request('companion.device', input);
    if (input.action === 'submit' || input.action === 'resume') {
      const view = await client.request<CompanionView>('companion.device', {
        action: 'view',
        token: input.token,
        after: Number.MAX_SAFE_INTEGER,
      });
      if (view.lease.epoch !== input.expectedControlEpoch)
        throw new HoraeError('COMPANION_CONTROL_CONFLICT', 'Control holder changed');
      if (view.device.access !== 'control' || view.lease.deviceId !== view.device.id)
        throw new HoraeError('COMPANION_CONTROL_REQUIRED', 'The device does not own control');
      const current = await client.request<UserTaskView | null>('control.userTask', {
        taskId: view.session.id,
        limit: 1,
      });
      if (!current)
        throw new HoraeError('SESSION_NOT_FOUND', 'The paired session no longer exists');
      await this.ports.preflight(current);
    }
    const response = await client.request<CompanionDispatch>('companion.device', input);
    if (response.form === 'submit') {
      await this.ports.afterSubmit(response.input, response.result);
      this.ports.changed();
      return sessionSubmissionFromReceipt(response.result.receipt);
    }
    if (response.form === 'stop') this.ports.afterStop(response.input, response.result);
    else this.ports.launch(response.result, response.runId);
    this.ports.changed();
    return client.request('control.sessionInfo', { taskId: response.result.task.id });
  }
}
