import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export function hasUnixControl(): boolean {
  return process.platform === 'linux' || process.platform === 'darwin';
}

function socketPath(name: string): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('LOCAL_CONTROL_UNAVAILABLE');
  // AF_UNIX paths must stay short even when the profile is deep in Application Support.
  const directory = join('/tmp', 'horae-control-' + uid);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST'))
      throw error;
  }
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new Error('UNSAFE_LOCAL_CONTROL_DIRECTORY');
  return join(directory, createHash('sha256').update(name).digest('hex').slice(0, 32) + '.sock');
}

function readFrame(socket: Socket): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  return new Promise((resolve, reject) => {
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('CONTROL_TIMEOUT')));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) socket.destroy(new Error('CONTROL_FRAME_TOO_LARGE'));
      else chunks.push(chunk);
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('CONTROL_CONNECTION_CLOSED')));
    socket.once('end', () => resolve(Buffer.concat(chunks, size)));
  });
}

export async function requestUnixControl(name: string, bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length > MAX_FRAME_BYTES) throw new Error('CONTROL_FRAME_TOO_LARGE');
  const socket = connect({ path: socketPath(name), allowHalfOpen: true });
  try {
    const reply = readFrame(socket);
    socket.end(bytes);
    return await reply;
  } finally {
    socket.destroy();
  }
}

export async function openUnixControl(options: {
  name: string;
  onRequest: (bytes: Uint8Array) => Promise<Uint8Array>;
  onError: () => void;
}): Promise<{ close(): Promise<void> }> {
  const path = socketPath(options.name);
  const connections = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    void readFrame(socket)
      .then((bytes) => options.onRequest(bytes))
      .then((bytes) => {
        if (bytes.length > MAX_FRAME_BYTES) throw new Error('CONTROL_FRAME_TOO_LARGE');
        socket.end(bytes);
      })
      .catch(() => socket.destroy());
  });
  server.maxConnections = 64;
  server.listen(path);
  await once(server, 'listening');
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  server.on('error', options.onError);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of connections) socket.destroy();
      }),
  };
}
