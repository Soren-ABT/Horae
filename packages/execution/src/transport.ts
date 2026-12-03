import http from 'node:http';

export interface EngineResponse {
  status: number;
  body: Buffer;
  truncated: boolean;
}
export interface EngineRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: Buffer | undefined;
  contentType?: string | undefined;
  maxBytes?: number | undefined;
  allowTruncation?: boolean | undefined;
  timeoutMs?: number;
}
export interface EngineTransport {
  request(request: EngineRequest): Promise<EngineResponse>;
  execStream?(input: {
    execId: string;
    timeoutMs: number;
    maxBytes: number;
    onOutput: (
      stream: 1 | 2,
      data: Buffer,
      write: (data: Buffer) => Promise<void>,
    ) => Promise<void>;
  }): Promise<void>;
}
export class EngineTransportError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}
/** Fixed local endpoint. DOCKER_HOST, shell arguments and caller-provided sockets are never read. */
export class LocalDockerTransport implements EngineTransport {
  async execStream(input: {
    execId: string;
    timeoutMs: number;
    maxBytes: number;
    onOutput: (
      stream: 1 | 2,
      data: Buffer,
      write: (data: Buffer) => Promise<void>,
    ) => Promise<void>;
  }): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(input.execId)) throw new EngineTransportError('ENGINE_EXEC_ID');
    const body = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\dockerDesktopLinuxEngine'
        : '/var/run/docker.sock';
    return new Promise<void>((resolve, reject) => {
      let socket: import('node:stream').Duplex | undefined,
        settled = false,
        total = 0,
        buffer = Buffer.alloc(0);
      let chain = Promise.resolve();
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.destroy();
        socket?.destroy();
        if (error) reject(error);
        else resolve();
      };
      const write = (data: Buffer) =>
        new Promise<void>((res, rej) => {
          if (!socket || settled) return rej(new EngineTransportError('ENGINE_STREAM_CLOSED'));
          socket.write(data, (e) => (e ? rej(e) : res()));
        });
      const feed = async (chunk: Buffer) => {
        total += chunk.length;
        if (total > input.maxBytes) throw new EngineTransportError('ENGINE_RESPONSE_LIMIT');
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 8) {
          const stream = buffer[0],
            length = buffer.readUInt32BE(4);
          if (
            (stream !== 1 && stream !== 2) ||
            buffer[1] ||
            buffer[2] ||
            buffer[3] ||
            length > input.maxBytes
          )
            throw new EngineTransportError('ENGINE_STREAM_FRAME');
          if (buffer.length < length + 8) break;
          const data = buffer.subarray(8, 8 + length);
          buffer = buffer.subarray(8 + length);
          await input.onOutput(stream, data, write);
        }
      };
      const request = http.request({
        socketPath,
        path: `/v1.51/exec/${input.execId}/start`,
        method: 'POST',
        agent: false,
        headers: {
          Host: 'localhost',
          Connection: 'Upgrade',
          Upgrade: 'tcp',
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      });
      const timer = setTimeout(
        () => done(new EngineTransportError('ENGINE_TIMEOUT')),
        input.timeoutMs,
      );
      timer.unref();
      request.on('upgrade', (response, connection, head) => {
        if (response.statusCode !== 101)
          return done(new EngineTransportError('ENGINE_UPGRADE_FAILED'));
        socket = connection;
        if (head.length) chain = chain.then(() => feed(head));
        connection.on('data', (chunk: Buffer) => {
          connection.pause();
          chain = chain
            .then(() => feed(chunk))
            .then(() => {
              if (!settled) connection.resume();
            });
          void chain.catch((e) =>
            done(e instanceof Error ? e : new EngineTransportError('ENGINE_STREAM_ERROR')),
          );
        });
        connection.on(
          'end',
          () =>
            void chain
              .then(() =>
                buffer.length ? done(new EngineTransportError('ENGINE_STREAM_INCOMPLETE')) : done(),
              )
              .catch((e) => done(e)),
        );
        connection.on('error', () => done(new EngineTransportError('ENGINE_STREAM_INTERRUPTED')));
        connection.on('close', () => {
          if (!settled)
            void chain
              .then(() =>
                done(
                  buffer.length ? new EngineTransportError('ENGINE_STREAM_INCOMPLETE') : undefined,
                ),
              )
              .catch((e) => done(e));
        });
      });
      request.on('response', () => done(new EngineTransportError('ENGINE_UPGRADE_REQUIRED')));
      request.on('error', () => done(new EngineTransportError('ENGINE_UNREACHABLE')));
      request.end(body);
    });
  }
  async request(input: EngineRequest): Promise<EngineResponse> {
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\dockerDesktopLinuxEngine'
        : '/var/run/docker.sock';
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (code: string) => {
        if (!settled) {
          settled = true;
          reject(new EngineTransportError(code));
        }
      };
      const request = http.request(
        {
          socketPath,
          method: input.method,
          path: input.path,
          agent: false,
          headers: {
            Host: 'localhost',
            ...(input.body
              ? {
                  'Content-Length': input.body.length,
                  'Content-Type': input.contentType ?? 'application/json',
                }
              : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          const max = input.maxBytes ?? 1024 * 1024;
          let length = 0;
          response.on('data', (chunk: Buffer) => {
            const remaining = Math.max(0, max - length);
            chunks.push(chunk.subarray(0, remaining));
            length += chunk.length;
            if (length > max) {
              if (input.allowTruncation && !settled) {
                settled = true;
                resolve({
                  status: response.statusCode ?? 0,
                  body: Buffer.concat(chunks),
                  truncated: true,
                });
              } else fail('ENGINE_RESPONSE_LIMIT');
              response.destroy();
              request.destroy();
            }
          });
          response.on('end', () => {
            if (!settled) {
              settled = true;
              resolve({
                status: response.statusCode ?? 0,
                body: Buffer.concat(chunks),
                truncated: false,
              });
            }
          });
          response.on('error', () => fail('ENGINE_RESPONSE_INTERRUPTED'));
        },
      );
      const timer = setTimeout(
        () => {
          fail('ENGINE_TIMEOUT');
          request.destroy();
        },
        Math.min(30_000, input.timeoutMs ?? 15_000),
      );
      timer.unref();
      request.on('close', () => clearTimeout(timer));
      request.on('error', () => fail('ENGINE_UNREACHABLE'));
      if (input.body) request.write(input.body);
      request.end();
    });
  }
}
