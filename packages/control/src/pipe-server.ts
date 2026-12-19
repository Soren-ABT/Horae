import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { NativePipeServer, protectSecret } from '../../host/src/index.js';
import { KernelClient } from '../../kernel/src/index.js';
import { PipeAuthenticator, type EndpointIdentity } from './pipe-auth.js';
import { DesktopService } from './service.js';
import { hasUnixControl, openUnixControl } from './unix-control.js';
import type { UserHostExecView } from '../../contracts/src/host-exec-grant.js';
import type { SessionInfo } from '../../contracts/src/session-api.js';
import { PtySessions } from './pty-sessions.js';
import { openPreviewChannel } from './preview-channel.js';
import { markUpgradeBackup } from '../../storage/src/upgrade-backup-origin.js';

export interface EndpointFile extends EndpointIdentity {
  pipeName: string;
  encryptedToken: string;
}
export interface UnixEndpointFile extends EndpointIdentity {
  pipeName: string;
  unixToken: string;
}
export function dataDirectoryHash(dataDir: string): string {
  const path = resolve(dataDir);
  return createHash('sha256')
    .update(process.platform === 'win32' ? path.toLowerCase() : path)
    .digest('hex');
}
export function endpointPath(dataDir: string): string {
  return join(dataDir, 'control-endpoint.json');
}

function publishEndpoint(path: string, endpoint: EndpointFile | UnixEndpointFile) {
  const temporary = `${path}.${endpoint.instanceId}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(endpoint));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export async function servePipeDaemon(dataDir: string): Promise<void> {
  const unix = hasUnixControl();
  const client = await KernelClient.open(dataDir);
  const key = randomBytes(32);
  let server: { close(): Promise<void> } | undefined;
  let terminals: PtySessions | undefined;
  let preview: Awaited<ReturnType<typeof openPreviewChannel>> | undefined;
  const instanceId = randomUUID();
  const path = endpointPath(dataDir);
  let closeResolve!: () => void;
  const closed = new Promise<void>((resolveClosed) => {
    closeResolve = resolveClosed;
  });
  const stop = () => closeResolve();
  let shuttingDown = false;
  let preparingUpdate = false;
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  let actorStopped = false;
  const unsubscribeStopped = client.onStopped(() => {
    actorStopped = true;
    shuttingDown = true;
    closeResolve();
  });
  const unsubscribeEvents = client.onEvents(() => void terminals?.observeGrants());
  try {
    const info = await client.info();
    const identity: EndpointIdentity = {
      protocolVersion: 1,
      instanceId,
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: info.ownerEpoch,
    };
    const service = new DesktopService(client, dataDir, () => {}, undefined, true);
    try {
      preview = await openPreviewChannel(key, identity, (input) =>
        service.handle('desktop.readAssistantPreview', input),
      );
    } catch (error) {
      // A profile that cannot bind loopback can still serve preview reads over its native pipe.
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EACCES', 'EPERM', 'EADDRINUSE', 'EADDRNOTAVAIL'].includes(code ?? '')) throw error;
    }
    terminals = new PtySessions(dataDir, async (taskId) => {
      const task = await client.request<SessionInfo | null>('control.sessionInfo', { taskId });
      if (!task) return null;
      const { grant } = (await service.handle('desktop.userHostExec', {
        taskId,
        limit: 1,
      })) as UserHostExecView;
      return grant?.state === 'ACTIVE' &&
        grant.authorizationVersion === task.fence.authorizationVersion
        ? { root: grant.rootPath, version: grant.authorizationVersion }
        : null;
    });
    const auth = new PipeAuthenticator(
      key,
      identity,
      async (method, params, mutationId) => {
        if (shuttingDown || preparingUpdate) throw new Error('DAEMON_STOPPING');
        if (method === 'ping')
          return {
            ...identity,
            eventCursor: await client.request('event.cursor'),
            ...(preview && { assistantPreviewPort: preview.port }),
          };
        if (method === 'profile.backup') {
          if (typeof params !== 'string' || params.length > 4096 || !isAbsolute(params))
            throw new Error('INVALID_BACKUP_DESTINATION');
          return client.backup(params);
        }
        if (method === 'terminal.command') return terminals!.command(params);
        if (method === 'profile.prepareUpdate') {
          if (typeof params !== 'string' || params.length > 4096 || !isAbsolute(params))
            throw new Error('INVALID_BACKUP_DESTINATION');
          preparingUpdate = true;
          try {
            await terminals!.shutdown();
            await service.stopActive();
            await client.backup(params);
            markUpgradeBackup(params, dataDir);
            return true;
          } finally {
            shuttingDown = true;
            shutdownTimer = setTimeout(() => closeResolve(), 15000);
          }
        }
        if (method === 'shutdown') {
          await terminals!.shutdown();
          await service.stopActive();
          shuttingDown = true;
          // A disconnected caller must not leave a fully drained daemon alive forever.
          shutdownTimer = setTimeout(() => closeResolve(), 15000);
          return true;
        }
        if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
        return service.handle(method, params, mutationId);
      },
      {
        onDelivered: (method) => {
          // Only close after the shutdown result has been retrieved, including deferred replies.
          if (method === 'shutdown' || method === 'profile.prepareUpdate') {
            if (shutdownTimer) clearTimeout(shutdownTimer);
            shutdownTimer = setTimeout(() => closeResolve(), 100);
          }
        },
      },
    );
    const secret = unix
      ? { unixToken: key.toString('base64') }
      : { encryptedToken: Buffer.from(await protectSecret(key)).toString('base64') };
    if (actorStopped) throw new Error('ACTOR_STOPPED');
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${instanceId}`;
    const options = {
      name: pipeName,
      onRequest: (bytes: Uint8Array) => auth.handle(bytes),
      onError: stop,
    };
    server = await (unix ? openUnixControl(options) : NativePipeServer.open(options));
    if (actorStopped) throw new Error('ACTOR_STOPPED');
    publishEndpoint(path, { ...identity, pipeName, ...secret });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    await closed;
    if (!actorStopped) await service.drain();
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (shutdownTimer) clearTimeout(shutdownTimer);
    unsubscribeStopped();
    unsubscribeEvents();
    preview?.close();
    await server?.close();
    await terminals?.shutdown();
    key.fill(0);
    try {
      await client.close();
    } finally {
      if (existsSync(path)) {
        try {
          if ((JSON.parse(readFileSync(path, 'utf8')) as EndpointFile).instanceId === instanceId)
            unlinkSync(path);
        } catch {
          /* Preserve a replacement or malformed discovery record for diagnosis. */
        }
      }
    }
  }
}
