import { Buffer } from 'node:buffer';
import type { ArtifactStore } from '../../storage/src/index.js';
import { HoraeError } from '../../contracts/src/index.js';
import {
  NET_LIMITS,
  NetFetchInputSchema,
  contentTypeAllowed,
  type NetFetchResult,
} from '../../contracts/src/net.js';
import { assertFetchTarget, assertResolvedAddresses } from './net-policy.js';

export interface NetResponseLike {
  status: number;
  url: string;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: ReadableStream<Uint8Array> | null;
}

export interface NetFetchDeps {
  fetch(
    url: string,
    init: { redirect: 'manual'; signal: AbortSignal; addresses: readonly string[] },
  ): Promise<NetResponseLike>;
  resolve(host: string): Promise<readonly string[]>;
  artifacts: ArtifactStore;
  now?: () => string;
}

function waitForNetwork<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', abort));
}

function discardResponse(response: NetResponseLike): void {
  void response.body?.cancel().catch(() => {});
}

export async function readNetworkBody(
  response: NetResponseLike,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    discardResponse(response);
    throw new HoraeError('NET_RESPONSE_TOO_LARGE', 'Response exceeds the byte limit');
  }
  if (!response.body) return Buffer.from(await waitForNetwork(response.arrayBuffer(), signal));
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await waitForNetwork(reader.read(), signal);
      if (part.done) return Buffer.concat(chunks, bytes);
      bytes += part.value.byteLength;
      if (bytes > maxBytes)
        throw new HoraeError('NET_RESPONSE_TOO_LARGE', 'Response exceeds the byte limit');
      chunks.push(part.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* A cancelled pending read releases its lock on settlement. */
    }
  }
}

/**
 * Bounded https fetcher. Redirects are followed manually so every hop is
 * re-validated; the body is stored as a content-addressed artifact.
 */
export class NetworkFetcher {
  constructor(private readonly deps: NetFetchDeps) {}

  async fetch(
    raw: unknown,
    domains: readonly string[],
    cancellation?: AbortSignal,
  ): Promise<NetFetchResult> {
    const input = NetFetchInputSchema.parse(raw);
    const maxBytes = input.maxBytes ?? NET_LIMITS.bytes;
    const timeoutMs = input.timeoutMs ?? NET_LIMITS.timeoutMs;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
    const redirects: string[] = [];
    let current = assertFetchTarget(input.url, domains);

    for (;;) {
      signal.throwIfAborted();
      const addresses = await waitForNetwork(this.deps.resolve(current.hostname), signal);
      assertResolvedAddresses(current.hostname, addresses);
      signal.throwIfAborted();
      const response = await waitForNetwork(
        this.deps.fetch(current.href, {
          redirect: 'manual',
          signal,
          addresses,
        }),
        signal,
      );
      if (response.status >= 300 && response.status < 400) {
        discardResponse(response);
        const location = response.headers.get('location');
        if (!location)
          throw new HoraeError('NET_REDIRECT_INVALID', 'Redirect is missing a location');
        if (redirects.length >= NET_LIMITS.redirects)
          throw new HoraeError('NET_TOO_MANY_REDIRECTS', 'Redirect limit exceeded');
        current = assertFetchTarget(new URL(location, current).href, domains);
        redirects.push(current.href);
        continue;
      }
      const contentType = (response.headers.get('content-type') ?? '')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (!contentType || !contentTypeAllowed(contentType)) {
        discardResponse(response);
        throw new HoraeError(
          'NET_CONTENT_TYPE_FORBIDDEN',
          `Content type is not fetchable: ${contentType || 'unknown'}`,
        );
      }
      const body = await readNetworkBody(response, maxBytes, signal);
      if (body.length > maxBytes)
        throw new HoraeError('NET_RESPONSE_TOO_LARGE', 'Response exceeds the byte limit');
      const artifact = this.deps.artifacts.put(body);
      return {
        status: response.status,
        finalUrl: current.href,
        contentType,
        bytes: body.length,
        artifactHash: artifact.hash,
        fetchedAt: (this.deps.now ?? (() => new Date().toISOString()))(),
        redirects,
      };
    }
  }
}
