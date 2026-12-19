import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PipeAuthenticator, type EndpointIdentity } from './pipe-auth.js';
import { ReadAssistantPreviewSchema } from '../../contracts/src/assistant-preview.js';

const route = '/preview';
const frameLimit = 8192;

/** A held read occupies a loopback socket independently of the serialized native control pipe. */
export async function openPreviewChannel(
  key: Buffer,
  identity: EndpointIdentity,
  read: (params: unknown) => Promise<unknown>,
) {
  const auth = new PipeAuthenticator(key, identity, (method, params) => {
    if (method !== 'desktop.readAssistantPreview') throw new Error('UNKNOWN_PREVIEW_METHOD');
    return read(ReadAssistantPreviewSchema.parse(params));
  });
  const server = createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== route ||
      req.headers.origin ||
      req.headers['content-type'] !== 'application/octet-stream'
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > frameLimit) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const bytes = await auth.handle(Buffer.concat(chunks));
      res
        .writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' })
        .end(bytes);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.maxConnections = 96;
  server.headersTimeout = 10_000;
  server.requestTimeout = 12_000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function requestPreviewFrame(port: number, bytes: Uint8Array, signal: AbortSignal) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from(bytes),
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error('PREVIEW_CHANNEL_UNAVAILABLE');
  return new Uint8Array(await response.arrayBuffer());
}
