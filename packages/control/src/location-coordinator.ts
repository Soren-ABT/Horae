import {
  LocationCommandSchema,
  LocationCredentialSchema,
  type LocationRecord,
  type NamedExecutionEnvironment,
  type RemoteSnapshot,
} from '../../contracts/src/execution-location.js';
import type { ExecutionEnvironment, PreparedExecution } from '../../contracts/src/execution.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { DockerExecutionBackend } from '../../execution/src/index.js';
import {
  namedEnvironment,
  NamedExecutionBackend,
  type RuntimePorts,
} from '../../execution/src/named-runtime.js';
import type { ExecutionBackend } from '../../kernel/src/execution-runner.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { CredentialVault } from './vault.js';
import { RemoteWorkspace } from './remote-workspace.js';

const named = (
  descriptor: PreparedExecution,
): descriptor is PreparedExecution & { environment: NamedExecutionEnvironment } =>
  descriptor.environment.profile === 'named-isolated-v1';

export class LocationCoordinator {
  readonly backend: ExecutionBackend;
  private readonly runtime: NamedExecutionBackend;

  constructor(
    private readonly dataDir: string,
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly vault: CredentialVault,
    private readonly changed: () => void,
    injected?: ExecutionBackend,
    ports?: Pick<RuntimePorts, 'native' | 'cloud'>,
  ) {
    this.runtime = new NamedExecutionBackend(dataDir, {
      ...ports,
      resolve: (id, revision, historical) =>
        client.request('execution.location', { action: 'resolve', id, revision, historical }),
      credential: async (ref) => LocationCredentialSchema.parse(JSON.parse(await vault.get(ref))),
    });
    const remote = this.runtime;
    const docker = injected ?? new DockerExecutionBackend(dataDir);
    this.backend = {
      probe: (environment?: ExecutionEnvironment) =>
        environment?.profile === 'named-isolated-v1'
          ? remote.probe(environment)
          : docker.probe(environment),
      prepare: (descriptor) =>
        named(descriptor) ? remote.prepare(descriptor) : docker.prepare(descriptor),
      start: (descriptor, handle, broker) =>
        named(descriptor)
          ? remote.start(descriptor, handle, broker)
          : docker.start(descriptor, handle, broker),
      inspect: (descriptor, handle) =>
        named(descriptor) ? remote.inspect(descriptor, handle) : docker.inspect(descriptor, handle),
      cancel: (descriptor, handle) =>
        named(descriptor) ? remote.cancel(descriptor, handle) : docker.cancel(descriptor, handle),
      collect: (descriptor, handle) =>
        named(descriptor) ? remote.collect(descriptor, handle) : docker.collect(descriptor, handle),
      cleanup: (descriptor, handle) =>
        named(descriptor) ? remote.cleanup(descriptor, handle) : docker.cleanup(descriptor, handle),
    };
  }

  close() {
    return this.runtime.close();
  }

  async handle(raw: unknown): Promise<unknown> {
    const command = LocationCommandSchema.parse(raw);
    if (command.action === 'configure') {
      const type = command.config.backend.kind;
      if (type === 'wsl' || type === 'ssh') {
        if (command.credential) throw new Error('REMOTE_CREDENTIAL_MISMATCH');
      } else if (command.credential?.kind !== type) throw new Error('REMOTE_CREDENTIAL_MISMATCH');
      const credentialRef = command.credential
        ? await this.vault.put(canonicalJson(command.credential))
        : null;
      try {
        const result = await this.client.request('execution.location', {
          action: 'store',
          config: command.config,
          expectedRevision: command.expectedRevision,
          credentialRef,
        });
        this.changed();
        return result;
      } catch (error) {
        if (
          credentialRef &&
          error instanceof HoraeError &&
          [
            'EXECUTION_LOCATION_CONFLICT',
            'EXECUTION_LOCATION_LIMIT',
            'EXECUTION_LOCATION_INVALID',
          ].includes(error.code)
        )
          this.vault.remove(credentialRef);
        throw error;
      }
    }
    if (command.action === 'disable' || command.action === 'info' || command.action === 'list') {
      const result = await this.client.request('execution.location', command);
      if (command.action === 'disable') this.changed();
      return result;
    }
    if (command.action === 'snapshot') {
      const request = {
        locationId: command.id,
        locationRevision: command.revision,
        requestId: command.requestId,
      };
      const prior = await this.client.request<RemoteSnapshot | null>(
        'execution.locationSnapshot',
        request,
      );
      if (prior) return prior;
      const location = await this.resolve(command.id, command.revision);
      const workspace = new RemoteWorkspace(this.runtime.native(location));
      const capture = await workspace.snapshot(this.dataDir, location.label);
      const result = await this.client.request('execution.locationSnapshot', {
        ...request,
        capture,
      });
      this.changed();
      return result;
    }
    const location = await this.resolve(command.id, command.revision);
    if (command.action === 'probe')
      return this.client.request(
        'execution.environmentRegister',
        await this.runtime.probe(namedEnvironment(location)),
      );
    const workspace = new RemoteWorkspace(this.runtime.native(location));
    if (command.action === 'list_files') return workspace.list(command.path);
    if (command.action === 'read_file') return workspace.read(command.path);
    return workspace.write(command.path, command.expectedHash, command.data);
  }

  private resolve(id: string, revision: number) {
    return this.client.request<LocationRecord>('execution.location', {
      action: 'resolve',
      id,
      revision,
    });
  }
}
