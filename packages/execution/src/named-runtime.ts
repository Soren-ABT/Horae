import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { programBrokerPolicy } from '../../contracts/src/program-broker.js';
import {
  ExecutionObservationSchema,
  EXECUTION_LIMITS,
  type ExecutionHandle,
  type ExecutionObservation,
  type ExecutionProbe,
  type PreparedExecution,
  type ExecutionPrepareResult,
  type ExecutionCollectResult,
  type ExecutionCleanupResult,
} from '../../contracts/src/execution.js';
import type {
  LocationCredential,
  LocationRecord,
  NamedExecutionEnvironment,
} from '../../contracts/src/execution-location.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { collectArtifactStream } from './artifact-profile.js';
import { connectCloudRuntime } from './cloud-runtime.js';
import { remoteController } from './remote-controller.js';
import { ProgramMessageStream, type ProgramBrokerPort } from './program-stream.js';
import {
  openCloudLocation,
  openNativeLocation,
  remoteError,
  sha256,
  type CloudDriver,
  type CloudMachine,
  type NativeLocation,
  type RemoteConnection,
} from './remote-transport.js';

type NamedDescriptor = PreparedExecution & { environment: NamedExecutionEnvironment };
type Selected = {
  connection: RemoteConnection;
  handle: ExecutionHandle;
  forget(): void;
  cloud: boolean;
};
const phase = z.object({
  phase: z.enum(['CREATED', 'RUNNING', 'EXITED', 'MISSING', 'UNKNOWN']),
  exitCode: z.number().int().min(0).max(255).optional(),
  startedAt: z.string().max(64).optional(),
  finishedAt: z.string().max(64).optional(),
  brokerData: z
    .string()
    .max(Math.ceil(65536 / 3) * 4)
    .optional(),
});
type BrokerFlight = { messages: ProgramMessageStream; seen: number; replies: number };
const prep = Buffer.from(remoteController).toString('base64');
const errorCode = (error: unknown) =>
  error instanceof HoraeError ? error.code : 'REMOTE_TRANSPORT_UNAVAILABLE';

export interface RuntimePorts {
  resolve(id: string, revision: number, historical: boolean): Promise<LocationRecord>;
  credential(reference: string): Promise<LocationCredential>;
  native?: typeof openNativeLocation;
  cloud?: typeof connectCloudRuntime;
}
export const namedEnvironment = (location: LocationRecord): NamedExecutionEnvironment => ({
  id: location.id,
  revision: location.revision,
  profile: 'named-isolated-v1',
  backend: location.backend.kind,
  configHash: location.configHash,
});
const isNative = (location: LocationRecord['backend']): location is NativeLocation =>
  location.kind === 'ssh' || location.kind === 'wsl';

export class NamedExecutionBackend {
  private readonly cloudDrivers = new Map<string, Promise<CloudDriver>>();
  private readonly machines = new Map<string, CloudMachine>();
  private readonly brokers = new Map<string, BrokerFlight>();
  private readonly namespace: string;

  constructor(
    private readonly dataDir: string,
    private readonly ports: RuntimePorts,
  ) {
    this.namespace = 'horae-' + sha256(dataDir).slice(0, 24);
  }

  async close() {
    const drivers = [...this.cloudDrivers.values()];
    this.machines.clear();
    this.brokers.clear();
    this.cloudDrivers.clear();
    await Promise.allSettled(drivers.map(async (entry) => (await entry).close?.()));
  }

  private driver(location: LocationRecord) {
    const key = location.configHash;
    let existing = this.cloudDrivers.get(key);
    if (!existing) {
      existing = (async () => {
        if (isNative(location.backend) || !location.credentialRef)
          throw remoteError('REMOTE_CREDENTIAL_MISMATCH');
        return (this.ports.cloud ?? connectCloudRuntime)(
          location.backend,
          await this.ports.credential(location.credentialRef),
        );
      })().catch((error: unknown) => {
        this.cloudDrivers.delete(key);
        throw error;
      });
      this.cloudDrivers.set(key, existing);
    }
    return existing;
  }

  native(location: LocationRecord): RemoteConnection {
    if (!isNative(location.backend)) throw remoteError('REMOTE_WORKSPACE_UNAVAILABLE');
    return (this.ports.native ?? openNativeLocation)(
      location.backend,
      this.namespace + '-' + sha256(location.id).slice(0, 16),
    );
  }

  async probe(environment: NamedExecutionEnvironment): Promise<ExecutionProbe> {
    let reason = 'Named runtime is ready.';
    let available = false;
    try {
      const location = await this.ports.resolve(environment.id, environment.revision, false);
      this.checkLocation(environment, location);
      if (isNative(location.backend))
        z.object({ ready: z.literal(true) }).parse(
          JSON.parse((await this.native(location).call({ action: 'probe' })).toString('utf8')),
        );
      else await (await this.driver(location)).probe();
      available = true;
    } catch (error) {
      reason = errorCode(error);
    }
    return {
      status: available ? 'AVAILABLE' : 'ENVIRONMENT_UNAVAILABLE',
      reasonCode: available ? 'READY' : 'RUNTIME_UNAVAILABLE',
      reason,
      checkedAt: new Date().toISOString(),
      environment,
      engineVersion: null,
      apiVersion: '1',
    };
  }

  private checkLocation(expected: NamedExecutionEnvironment, actual: LocationRecord) {
    if (canonicalJson(expected) !== canonicalJson(namedEnvironment(actual)))
      throw remoteError('REMOTE_LOCATION_CHANGED');
  }

  private async select(
    p: NamedDescriptor,
    prior?: ExecutionHandle | null,
    create = false,
  ): Promise<Selected | null> {
    const expected = p.environment;
    if (
      p.profileHash !== sha256(canonicalJson(expected)) ||
      p.requestHash !==
        sha256(
          canonicalJson({ request: p.request, environment: expected, profileHash: p.profileHash }),
        )
    )
      throw remoteError('REMOTE_JOB_INVALID');
    const location = await this.ports.resolve(expected.id, expected.revision, !create);
    this.checkLocation(expected, location);
    const stamp = sha256(canonicalJson([this.namespace, p.requestHash, location.configHash]));
    const name = 'horae-' + stamp.slice(0, 46);
    const make = (runtimeId: string, connection: RemoteConnection, cloud: boolean): Selected => {
      const handle = {
        requestHash: p.requestHash,
        runtimeId,
        containerId: sha256(canonicalJson([stamp, runtimeId])),
        stagingContainerId: sha256(stamp + ':input'),
        userExecId: sha256(stamp + ':run'),
      };
      if (prior && canonicalJson(prior) !== canonicalJson(handle))
        throw remoteError('REMOTE_RESOURCE_IDENTITY_MISMATCH');
      return { connection, handle, cloud, forget: () => this.machines.delete(name) };
    };
    if (isNative(location.backend)) return make(name, this.native(location), false);
    let machine = this.machines.get(name);
    if (!machine) {
      const driver = await this.driver(location);
      machine = (await driver.get(name, stamp)) ?? undefined;
      if (!machine && create)
        machine = await driver.create(
          name,
          Math.min(420_000, p.request.timeoutMs + 120_000),
          stamp,
        );
      if (!machine) return null;
      this.machines.set(name, machine);
    }
    return make(machine.id, openCloudLocation(machine), true);
  }

  async prepare(p: NamedDescriptor): Promise<ExecutionPrepareResult> {
    try {
      const selected = await this.select(p, null, true);
      if (!selected) throw remoteError('REMOTE_RESOURCE_MISSING');
      const artifacts = new ArtifactStore(this.dataDir);
      let archive: Buffer;
      try {
        archive = artifacts.read(p.inputArchiveHash, EXECUTION_LIMITS.archiveBytes);
      } finally {
        artifacts.close();
      }
      const result = phase.parse(
        JSON.parse(
          (
            await selected.connection.call({
              action: 'prepare',
              id: p.requestHash,
              archive: archive.toString('base64'),
              archiveHash: p.inputArchiveHash,
              source: prep,
            })
          ).toString('utf8'),
        ),
      );
      if (result.phase !== 'CREATED') throw remoteError('REMOTE_JOB_INVALID');
      return { status: 'PREPARED', handle: selected.handle, reason: 'Immutable workspace staged.' };
    } catch (error) {
      const reason = errorCode(error);
      return {
        status: [
          'REMOTE_SANDBOX_UNAVAILABLE',
          'REMOTE_CLOUD_CONTROL_UNAVAILABLE',
          'REMOTE_ARCHIVE_MISMATCH',
        ].includes(reason)
          ? 'ERROR'
          : 'UNKNOWN',
        handle: null,
        reason,
      };
    }
  }

  private observed(
    state: ExecutionObservation['state'],
    handle: ExecutionHandle | null,
    reason: string,
    value?: z.infer<typeof phase>,
  ) {
    return ExecutionObservationSchema.parse({
      state,
      handle,
      reason,
      exitCode: value?.exitCode ?? null,
      oomKilled: null,
      startedAt: value?.startedAt ?? null,
      finishedAt: value?.finishedAt ?? null,
      observedAt: new Date().toISOString(),
    });
  }

  private async command(
    p: NamedDescriptor,
    action: 'start' | 'inspect' | 'stop',
    prior?: ExecutionHandle | null,
  ): Promise<ExecutionObservation> {
    try {
      const selected = await this.select(p, prior);
      if (!selected) return this.observed('MISSING', prior ?? null, 'Named runtime is absent.');
      const flight = this.brokers.get(p.requestHash);
      const policy = p.request.programBroker;
      const raw = await selected.connection.call({
        id: p.requestHash,
        action,
        ...(action === 'start'
          ? {
              argv: p.request.argv,
              cwd: p.request.cwdRelative ?? null,
              timeout: p.request.timeoutMs,
              output: p.request.outputLimitBytes,
              ...(policy
                ? {
                    broker: {
                      jobId: p.request.jobId,
                      maxBytes: programBrokerPolicy(policy).maxTotalBytes,
                    },
                  }
                : {}),
            }
          : {}),
        ...(action === 'inspect' && flight ? { brokerOffset: flight.seen } : {}),
      });
      const parsed = phase.parse(JSON.parse(raw.toString('utf8')));
      if (action === 'inspect' && flight) {
        try {
          if (parsed.phase === 'RUNNING' && parsed.brokerData)
            await this.consumeBroker(p.requestHash, selected.connection, flight, parsed.brokerData);
          if (parsed.phase === 'EXITED' || parsed.phase === 'MISSING') {
            this.brokers.delete(p.requestHash);
            flight.messages.finish();
          }
        } catch {
          this.brokers.delete(p.requestHash);
          await selected.connection.call({ action: 'stop', id: p.requestHash }).catch(() => {});
          throw remoteError('REMOTE_BROKER_PROTOCOL');
        }
      }
      return this.observed(parsed.phase, selected.handle, 'Named runtime observation.', parsed);
    } catch (error) {
      return this.observed('UNKNOWN', prior ?? null, errorCode(error));
    }
  }

  private async consumeBroker(
    id: string,
    connection: RemoteConnection,
    flight: BrokerFlight,
    encoded: string,
  ) {
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw remoteError('REMOTE_BROKER_PROTOCOL');
    await flight.messages.feed(bytes, async (response) => {
      await connection.call({
        action: 'broker_response',
        id,
        offset: flight.replies,
        data: response.toString('base64'),
      });
      flight.replies += response.length;
    });
    flight.seen += bytes.length;
  }

  start(p: NamedDescriptor, prior?: ExecutionHandle | null, broker?: ProgramBrokerPort) {
    const policy = p.request.programBroker;
    if (policy) {
      if (!broker)
        return Promise.resolve(this.observed('UNKNOWN', prior ?? null, 'REMOTE_BROKER_REQUIRED'));
      const messages = new ProgramMessageStream(
        p.request.jobId,
        async (request) => {
          if (!(await broker.canContinue())) throw remoteError('REMOTE_BROKER_CLOSED');
          return broker.request(request);
        },
        policy,
      );
      this.brokers.set(p.requestHash, { messages, seen: 0, replies: 0 });
    }
    return this.command(p, 'start', prior);
  }
  inspect(p: NamedDescriptor, prior?: ExecutionHandle | null) {
    return this.command(p, 'inspect', prior);
  }
  cancel(p: NamedDescriptor, prior?: ExecutionHandle | null) {
    return this.command(p, 'stop', prior);
  }

  async collect(
    p: NamedDescriptor,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionCollectResult> {
    try {
      const observation = await this.inspect(p, handle);
      const selected = await this.select(p, handle);
      if (observation.state !== 'EXITED' || observation.exitCode === null || !selected)
        throw remoteError('REMOTE_OUTPUT_UNAVAILABLE');
      const wire = await selected.connection.call({
        action: 'collect',
        id: p.requestHash,
        paths: p.request.exportPaths ?? [],
      });
      const { containerId, userExecId } = selected.handle;
      const output = collectArtifactStream(
        this.dataDir,
        p,
        { containerId, userExecId: userExecId!, exitCode: observation.exitCode },
        wire,
      );
      return {
        status: 'COLLECTED',
        output: { ...output, observation },
        reason: 'Named runtime output verified.',
      };
    } catch (error) {
      return { status: 'ERROR', output: null, reason: errorCode(error) };
    }
  }

  async cleanup(
    p: NamedDescriptor,
    handle?: ExecutionHandle | null,
  ): Promise<ExecutionCleanupResult> {
    this.brokers.delete(p.requestHash);
    try {
      const selected = await this.select(p, handle);
      if (selected?.cloud) {
        await selected.connection.close();
        selected.forget();
      } else if (selected) {
        const result = phase.parse(
          JSON.parse(
            (await selected.connection.call({ action: 'cleanup', id: p.requestHash })).toString(
              'utf8',
            ),
          ),
        );
        if (result.phase !== 'MISSING') throw remoteError('REMOTE_JOB_UNCONFIRMED');
      }
      return { status: 'CLEANED', reason: 'Named runtime resources released.' };
    } catch (error) {
      return { status: 'UNKNOWN', reason: errorCode(error) };
    }
  }
}
