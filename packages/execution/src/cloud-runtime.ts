import type {
  LocationBackend,
  LocationCredential,
} from '../../contracts/src/execution-location.js';
import {
  remoteError,
  shellQuote,
  type CloudDriver,
  type CloudMachine,
} from './remote-transport.js';

type CloudLocation = Extract<LocationBackend, { kind: 'modal' | 'daytona' | 'vercel' }>;
export interface CloudSdkLoaders {
  modal: () => Promise<Pick<typeof import('modal'), 'ModalClient' | 'NotFoundError'>>;
  daytona: () => Promise<Pick<typeof import('@daytona/sdk'), 'Daytona'>>;
  vercel: () => Promise<Pick<typeof import('@vercel/sandbox'), 'Sandbox' | 'APIError'>>;
}
const loaders: CloudSdkLoaders = {
  modal: () => import('modal'),
  daytona: () => import('@daytona/sdk'),
  vercel: () => import('@vercel/sandbox'),
};

const missing = (error: unknown) =>
  error instanceof Error &&
  (('statusCode' in error && error.statusCode === 404) ||
    error.name === 'DaytonaNotFoundError' ||
    ('status' in error && error.status === 404));
const assertStamp = (claimed: string | undefined, expected: string) => {
  if (claimed !== expected) throw remoteError('REMOTE_RESOURCE_IDENTITY_MISMATCH');
};

async function modalDriver(
  location: Extract<CloudLocation, { kind: 'modal' }>,
  auth: Extract<LocationCredential, { kind: 'modal' }>,
  sdk: CloudSdkLoaders,
): Promise<CloudDriver> {
  const { ModalClient, NotFoundError } = await sdk.modal();
  const modal = new ModalClient({
    tokenId: auth.tokenId,
    tokenSecret: auth.tokenSecret,
    ...(location.environment ? { environment: location.environment } : {}),
    timeoutMs: 35_000,
    maxRetries: 0,
  });
  const app = () => modal.apps.fromName(location.app, { createIfMissing: false });
  function machine(sandbox: import('modal').Sandbox): CloudMachine {
    return {
      id: sandbox.sandboxId,
      upload: (path, content) => sandbox.filesystem.writeBytes(content, path),
      download: async (path) => Buffer.from(await sandbox.filesystem.readBytes(path)),
      async execute(argv) {
        const command = await sandbox.exec(argv, {
          timeoutMs: 35_000,
          stdout: 'pipe',
          stderr: 'pipe',
          mode: 'text',
        });
        const [stdout, stderr, code] = await Promise.all([
          command.stdout.readText(),
          command.stderr.readText(),
          command.wait(),
        ]);
        return { code, stdout, stderr };
      },
      delete: () => sandbox.terminate(),
    };
  }
  return {
    probe: async () => {
      await app();
    },
    async get(name, stamp) {
      try {
        const sandbox = await modal.sandboxes.fromName(location.app, name);
        assertStamp((await sandbox.getTags()).horae, stamp);
        return machine(sandbox);
      } catch (error) {
        if (error instanceof NotFoundError) return null;
        throw error;
      }
    },
    async create(name, timeoutMs, stamp) {
      const sandbox = await modal.sandboxes.create(
        await app(),
        modal.images.fromRegistry(location.image),
        {
          name,
          timeoutMs,
          cpu: 1,
          cpuLimit: 2,
          memoryMiB: 1024,
          memoryLimitMiB: 1024,
          blockNetwork: true,
          tags: { horae: stamp },
        },
      );
      return machine(sandbox);
    },
    close: async () => {
      modal.close();
    },
  };
}

async function daytonaDriver(
  location: Extract<CloudLocation, { kind: 'daytona' }>,
  auth: Extract<LocationCredential, { kind: 'daytona' }>,
  sdk: CloudSdkLoaders,
): Promise<CloudDriver> {
  const { Daytona } = await sdk.daytona();
  const daytona = new Daytona({ apiKey: auth.apiKey });
  const client = daytona.v0;
  function machine(sandbox: import('@daytona/sdk/v0').Sandbox): CloudMachine {
    return {
      id: sandbox.id,
      upload: (path, content) => sandbox.fs.uploadFile(content, path, 35),
      download: (path) => sandbox.fs.downloadFile(path, 35),
      async execute(argv) {
        const result = await sandbox.process.executeCommand(
          argv.map(shellQuote).join(' '),
          '/',
          undefined,
          35,
        );
        return {
          code: result.exitCode,
          stdout: result.exitCode === 0 ? result.result : '',
          stderr: result.exitCode === 0 ? '' : result.result,
        };
      },
      delete: () => client.delete(sandbox, 35, true),
    };
  }
  return {
    probe: async () => {
      await client.snapshot.get(location.snapshot);
    },
    async get(name, stamp) {
      try {
        const sandbox = await client.get(name);
        assertStamp(sandbox.labels?.horae, stamp);
        return machine(sandbox);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async create(name, timeoutMs, stamp) {
      const sandbox = await client.create(
        {
          name,
          snapshot: location.snapshot,
          user: 'root',
          public: false,
          networkBlockAll: true,
          ephemeral: true,
          autoStopInterval: Math.ceil(timeoutMs / 60_000),
          ttlMinutes: Math.ceil(timeoutMs / 60_000),
          labels: { horae: stamp },
          ...(location.target ? { target: location.target } : {}),
        },
        { timeout: 60 },
      );
      return machine(sandbox);
    },
    close: () => daytona[Symbol.asyncDispose](),
  };
}

async function vercelDriver(
  location: Extract<CloudLocation, { kind: 'vercel' }>,
  auth: Extract<LocationCredential, { kind: 'vercel' }>,
  sdk: CloudSdkLoaders,
): Promise<CloudDriver> {
  const { Sandbox } = await sdk.vercel();
  const credentials = { token: auth.token, teamId: location.teamId, projectId: location.projectId };
  function machine(sandbox: import('@vercel/sandbox').Sandbox): CloudMachine {
    return {
      id: sandbox.name,
      upload: (path, content) => sandbox.writeFiles([{ path, content, mode: 0o600 }]),
      download: (path) => sandbox.readFileToBuffer({ path }),
      async execute([cmd, ...args]) {
        const result = await sandbox.runCommand({
          cmd: cmd!,
          args,
          sudo: true,
          signal: AbortSignal.timeout(35_000),
        });
        return {
          code: result.exitCode,
          stdout: await result.stdout(),
          stderr: await result.stderr(),
        };
      },
      delete: async () => {
        try {
          await sandbox.delete({ signal: AbortSignal.timeout(35_000) });
        } catch (error) {
          if (!missing(error)) throw error;
        }
      },
    };
  }
  return {
    probe: async () => {
      await Sandbox.list({ ...credentials, limit: 1, signal: AbortSignal.timeout(15_000) });
    },
    async get(name, stamp) {
      try {
        const sandbox = await Sandbox.get({
          ...credentials,
          name,
          resume: false,
          signal: AbortSignal.timeout(15_000),
        });
        assertStamp(sandbox.tags?.horae, stamp);
        if (sandbox.persistent) throw remoteError('REMOTE_RESOURCE_IDENTITY_MISMATCH');
        return machine(sandbox);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async create(name, timeout, stamp) {
      const sandbox = await Sandbox.create({
        ...credentials,
        name,
        persistent: false,
        networkPolicy: 'deny-all',
        timeout,
        resources: { vcpus: 1 },
        tags: { horae: stamp },
        ...(location.region ? { region: location.region } : {}),
        signal: AbortSignal.timeout(80_000),
      });
      return machine(sandbox);
    },
  };
}

export async function connectCloudRuntime(
  location: CloudLocation,
  credential: LocationCredential,
  sdk = loaders,
): Promise<CloudDriver> {
  if (location.kind === 'modal' && credential.kind === 'modal')
    return modalDriver(location, credential, sdk);
  if (location.kind === 'daytona' && credential.kind === 'daytona')
    return daytonaDriver(location, credential, sdk);
  if (location.kind === 'vercel' && credential.kind === 'vercel')
    return vercelDriver(location, credential, sdk);
  throw remoteError('REMOTE_CREDENTIAL_MISMATCH');
}
