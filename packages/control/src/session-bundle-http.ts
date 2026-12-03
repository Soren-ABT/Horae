import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  SESSION_BUNDLE_MAGIC,
  SESSION_BUNDLE_MANIFEST_BYTES,
  SESSION_BUNDLE_MEDIA_TYPE,
  SessionBundleImportOptionsSchema,
  SessionBundleManifestSchema,
} from '../../contracts/src/session-bundle.js';
import { ArtifactStore } from '../../storage/src/index.js';
import { HttpFailure, json } from './control-http.js';
import type { SessionCommands } from './session-commands.js';

const MAGIC = Buffer.from(SESSION_BUNDLE_MAGIC);
const HEADER_BYTES = MAGIC.length + 4 + 32;
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const invalid = (message: string) => new HttpFailure(400, 'SESSION_BUNDLE_INVALID', message);

function readManifest(bytes: Buffer) {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalid('The bundle manifest is not valid UTF-8 JSON.');
  }
  return SessionBundleManifestSchema.parse(raw);
}

function bodyReader(request: IncomingMessage) {
  const chunks = request.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>;
  let remainder: Buffer = Buffer.alloc(0);
  return {
    async take(size: number): Promise<Buffer> {
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < bytes.length) {
        if (!remainder.length) {
          const chunk = await chunks.next();
          if (chunk.done)
            throw invalid('The bundle ended before all declared bytes were received.');
          remainder = chunk.value;
        }
        const length = Math.min(remainder.length, bytes.length - offset);
        remainder.copy(bytes, offset, 0, length);
        remainder = remainder.subarray(length);
        offset += length;
      }
      return bytes;
    },
    async atEnd() {
      return remainder.length === 0 && !!(await chunks.next()).done;
    },
    async close() {
      await chunks.return?.();
    },
  };
}

export async function importSessionBundleHttp(
  commands: SessionCommands,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) {
  if (
    request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
    SESSION_BUNDLE_MEDIA_TYPE
  )
    throw new HttpFailure(
      415,
      'CONTENT_TYPE_REQUIRED',
      `Send a ${SESSION_BUNDLE_MEDIA_TYPE} body.`,
    );
  const params = [...url.searchParams];
  if (new Set(params.map(([key]) => key)).size !== params.length)
    throw new HttpFailure(400, 'INVALID_REQUEST', 'Duplicate bundle import parameter.');
  const input = SessionBundleImportOptionsSchema.parse(Object.fromEntries(params));
  return commands.withBundleDirectory(async (directory) => {
    const reader = bodyReader(request);
    let staging: string | undefined;
    try {
      const header = await reader.take(HEADER_BYTES);
      if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw invalid('Unknown bundle format.');
      const manifestSize = header.readUInt32BE(MAGIC.length);
      if (!manifestSize || manifestSize > SESSION_BUNDLE_MANIFEST_BYTES)
        throw new HttpFailure(
          413,
          'SESSION_BUNDLE_LIMIT',
          'The bundle manifest exceeds its size limit.',
        );
      const manifestBytes = await reader.take(manifestSize);
      if (!checksum(manifestBytes).equals(header.subarray(MAGIC.length + 4)))
        throw invalid('The bundle manifest checksum differs.');
      const manifest = readManifest(manifestBytes);
      const expected =
        HEADER_BYTES +
        manifestSize +
        manifest.artifacts.reduce((size, artifact) => size + artifact.size, 0);
      if (
        request.headers['content-length'] &&
        Number(request.headers['content-length']) !== expected
      )
        throw invalid('The bundle byte count differs from its manifest.');

      staging = await mkdtemp(join(directory, '.session-bundle-'));
      for (const { hash, size } of manifest.artifacts) {
        const bytes = await reader.take(size);
        if (checksum(bytes).toString('hex') !== hash)
          throw invalid('A bundled artifact checksum differs.');
        await writeFile(join(staging, hash), bytes, { flag: 'wx', mode: 0o600 });
      }
      if (!(await reader.atEnd())) throw invalid('The bundle has undeclared trailing bytes.');
      if (response.destroyed) return;

      const artifacts = new ArtifactStore(directory);
      try {
        for (const { hash } of manifest.artifacts) {
          if (response.destroyed) return;
          const bytes = await readFile(join(staging, hash));
          if (artifacts.put(bytes).hash !== hash) throw invalid('A staged artifact changed.');
        }
        if (response.destroyed) return;
        const hash = artifacts.put(manifestBytes).hash;
        return json(response, 201, await commands.importBundle(input, hash));
      } finally {
        artifacts.close();
      }
    } finally {
      await reader.close().catch(() => {});
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  });
}

export function exportSessionBundleHttp(
  commands: SessionCommands,
  response: ServerResponse,
  taskId: string,
  resource?: 'manifest' | 'artifact',
  requestedHash?: string,
) {
  return commands.withBundleDirectory(async (directory) => {
    const reference = await commands.bundleManifest(taskId);
    if (response.destroyed) return;
    const artifacts = new ArtifactStore(directory, { readOnly: true });
    const disconnect = new AbortController();
    const close = () => disconnect.abort();
    response.once('close', close);
    const send = async (bytes: Buffer) => {
      disconnect.signal.throwIfAborted();
      if (bytes.length && !response.write(bytes))
        await once(response, 'drain', { signal: disconnect.signal });
    };
    const headers = (contentType: string, bytes: number) =>
      response.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': bytes,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
    try {
      const manifestBytes = artifacts.read(reference.hash, SESSION_BUNDLE_MANIFEST_BYTES);
      if (resource === 'manifest') {
        headers('application/json; charset=utf-8', manifestBytes.length).end(manifestBytes);
        return;
      }
      const manifest = readManifest(manifestBytes);
      if (resource === 'artifact') {
        const artifact = manifest.artifacts.find(({ hash }) => hash === requestedHash);
        if (!artifact)
          throw new HttpFailure(
            404,
            'SESSION_ARTIFACT_NOT_FOUND',
            'The artifact is outside this session bundle.',
          );
        const bytes = artifacts.read(artifact.hash, artifact.size);
        if (bytes.length !== artifact.size)
          throw invalid('An artifact differs from its declared byte count.');
        headers('application/octet-stream', bytes.length).end(bytes);
        return;
      }

      const header = Buffer.alloc(HEADER_BYTES);
      MAGIC.copy(header);
      header.writeUInt32BE(manifestBytes.length, MAGIC.length);
      checksum(manifestBytes).copy(header, MAGIC.length + 4);
      headers(
        SESSION_BUNDLE_MEDIA_TYPE,
        header.length +
          manifestBytes.length +
          manifest.artifacts.reduce((size, item) => size + item.size, 0),
      );
      await send(header);
      await send(manifestBytes);
      for (const { hash, size } of manifest.artifacts) {
        const bytes = artifacts.read(hash, size);
        if (bytes.length !== size)
          throw invalid('An artifact differs from its declared byte count.');
        await send(bytes);
      }
      response.end();
    } catch (error) {
      if (disconnect.signal.aborted) return;
      if (!response.headersSent) throw error;
      response.destroy();
    } finally {
      response.off('close', close);
      artifacts.close();
    }
  });
}
