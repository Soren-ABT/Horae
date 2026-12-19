import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { PendingPipeReplies, pollDispatchTimeout } from './pipe-replies.js';
import { setTimeout as delay } from 'node:timers/promises';

export interface EndpointIdentity {
  protocolVersion: 1;
  instanceId: string;
  dataDirHash: string;
  ownerEpoch: number;
}
type JsonRecord = Record<string, unknown>;
// Leave framing/MAC overhead below the native bridge's 4 MiB hard boundary.
export const MAX_AUTHENTICATED_RESPONSE_BYTES = 4 * 1024 * 1024 - 1024;
function signature(key: Uint8Array, body: unknown): string {
  return createHmac('sha256', key).update(canonicalJson(body)).digest('hex');
}
function matches(key: Uint8Array, body: unknown, mac: unknown): boolean {
  if (typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac)) return false;
  return timingSafeEqual(Buffer.from(signature(key, body), 'hex'), Buffer.from(mac, 'hex'));
}
function nonce(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/** Mutual instance authentication over the OS-restricted pipe; one-use bounded challenges. */
export class PipeAuthenticator {
  private challenges = new Map<string, { serverNonce: string; expiresAt: number }>();
  private readonly replies = new PendingPipeReplies();
  private readonly dispatchTimeoutMs: number;
  constructor(
    private readonly key: Uint8Array,
    private readonly identity: EndpointIdentity,
    private readonly dispatch: (
      method: string,
      params: unknown,
      mutationId: string,
    ) => Promise<unknown>,
    private readonly options: {
      dispatchTimeoutMs?: number;
      onDelivered?: (method: string) => void;
    } = {},
  ) {
    this.dispatchTimeoutMs = options.dispatchTimeoutMs ?? 12_000;
    if (
      !Number.isInteger(this.dispatchTimeoutMs) ||
      this.dispatchTimeoutMs < 1 ||
      this.dispatchTimeoutMs > 12_000
    )
      throw new Error('INVALID_DISPATCH_TIMEOUT');
  }

  private proven(input: JsonRecord): boolean {
    const { mac, ...body } = input;
    return (
      input.instanceId === this.identity.instanceId &&
      input.dataDirHash === this.identity.dataDirHash &&
      input.ownerEpoch === this.identity.ownerEpoch &&
      input.protocolVersion === 1 &&
      matches(this.key, body, mac)
    );
  }
  private response(input: JsonRecord, value: JsonRecord): Uint8Array {
    const identity = {
      kind: 'response',
      ...this.identity,
      requestId: input.requestId,
      clientNonce: input.clientNonce,
    };
    let response: JsonRecord = { ...identity, ...value };
    if (
      Buffer.byteLength(JSON.stringify(response), 'utf8') >
      MAX_AUTHENTICATED_RESPONSE_BYTES - 128
    )
      response = {
        ...identity,
        error: {
          code: 'RESPONSE_TOO_LARGE',
          message:
            'Response exceeds the local transport limit. Query a smaller range; a mutation may already be committed and must retain its original identity.',
        },
      };
    return Buffer.from(JSON.stringify({ ...response, mac: signature(this.key, response) }));
  }
  private async dispatchReply(input: JsonRecord): Promise<Uint8Array> {
    try {
      const result = await this.boundedDispatch(
        input.method as string,
        input.params,
        input.requestId as string,
        input.responseMode === 'poll-v1' && this.options.dispatchTimeoutMs === undefined
          ? pollDispatchTimeout(input.method as string)
          : this.dispatchTimeoutMs,
      );
      return this.response(input, { result: result ?? null });
    } catch (failure) {
      return this.response(input, {
        error: {
          code:
            typeof failure === 'object' && failure !== null && 'code' in failure
              ? String(failure.code)
              : 'HARNESS_ERROR',
          message: failure instanceof Error ? failure.message : 'Local command failed',
        },
      });
    }
  }
  private unknownReply(input: JsonRecord): Uint8Array {
    return this.response(input, {
      error: {
        code: 'RESULT_UNKNOWN',
        message:
          'Transport confirmation is unavailable. Query durable state using the original mutation identity; do not replay external effects.',
      },
    });
  }
  private poll(input: JsonRecord): Uint8Array {
    if (!nonce(input.clientNonce) || typeof input.requestId !== 'string' || !this.proven(input))
      return Buffer.from(JSON.stringify({ error: 'AUTH_FAILED' }));
    const entry = this.replies.take(input.clientNonce, input.requestId);
    if (!entry) return this.unknownReply(input);
    if (!entry.bytes) return this.response(input, { pending: true });
    this.options.onDelivered?.(entry.method);
    return entry.bytes;
  }

  private async boundedDispatch(
    method: string,
    params: unknown,
    mutationId: string,
    timeoutMs: number,
  ): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    // Promise.race observes both eventual outcomes, including rejection after the
    // timeout. It bounds the reply wait; it does not cancel or replay the work.
    const work = Promise.resolve().then(() => this.dispatch(method, params, mutationId));
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Object.assign(
                  new Error(
                    'Local dispatch confirmation timed out. The operation may commit later; query state using its original mutation identity before retrying.',
                  ),
                  { code: 'RESULT_UNKNOWN' },
                ),
              ),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async handle(bytes: Uint8Array): Promise<Uint8Array> {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
    try {
      const input = JSON.parse(Buffer.from(bytes).toString('utf8')) as JsonRecord;
      if (input.kind === 'poll') return this.poll(input);
      for (const [id, challenge] of this.challenges)
        if (challenge.expiresAt < Date.now()) this.challenges.delete(id);
      if (input.kind === 'hello' && nonce(input.clientNonce) && input.protocolVersion === 1) {
        if (this.challenges.size >= 128) return encode({ error: 'AUTH_BUSY' });
        const serverNonce = randomBytes(32).toString('hex');
        this.challenges.set(input.clientNonce, { serverNonce, expiresAt: Date.now() + 10000 });
        const body = {
          kind: 'challenge',
          ...this.identity,
          clientNonce: input.clientNonce,
          serverNonce,
        };
        return encode({ ...body, mac: signature(this.key, body) });
      }
      if (
        input.kind !== 'request' ||
        !nonce(input.clientNonce) ||
        !nonce(input.serverNonce) ||
        typeof input.requestId !== 'string' ||
        input.requestId.length === 0 ||
        input.requestId.length > 128 ||
        typeof input.method !== 'string' ||
        input.method.length > 128
      )
        return encode({ error: 'AUTH_FAILED' });
      const challenge = this.challenges.get(input.clientNonce);
      if (!challenge || challenge.serverNonce !== input.serverNonce)
        return encode({ error: 'AUTH_FAILED' });
      if (!this.proven(input)) return encode({ error: 'AUTH_FAILED' });
      this.challenges.delete(input.clientNonce);
      if (input.responseMode === 'poll-v1') {
        const admitted = this.replies.start(
          input.clientNonce,
          input.requestId,
          input.method,
          () => this.dispatchReply(input),
          () => this.unknownReply(input),
        );
        return admitted
          ? this.response(input, { pending: true })
          : this.response(input, {
              error: {
                code: 'CONTROL_BUSY',
                message: 'Too many pending local replies; this request was not dispatched.',
              },
            });
      }
      const response = await this.dispatchReply(input);
      this.options.onDelivered?.(input.method);
      return response;
    } catch {
      return encode({ error: 'AUTH_FAILED' });
    }
  }
}

export async function authenticatedRequest<T>(
  key: Uint8Array,
  identity: EndpointIdentity,
  transport: (payload: Uint8Array) => Promise<Uint8Array>,
  method: string,
  params?: unknown,
  requestId: string = randomUUID(),
  options: { responseMode?: 'poll-v1' } = {},
): Promise<T> {
  const deadline =
    Date.now() + (options.responseMode === 'poll-v1' ? pollDispatchTimeout(method) + 3000 : 15000);
  const clientNonce = randomBytes(32).toString('hex');
  const decode = (bytes: Uint8Array) =>
    JSON.parse(Buffer.from(bytes).toString('utf8')) as JsonRecord;
  const challenge = decode(
    await transport(
      Buffer.from(JSON.stringify({ kind: 'hello', protocolVersion: 1, clientNonce })),
    ),
  );
  const { mac, ...challengeBody } = challenge;
  if (
    challenge.kind !== 'challenge' ||
    challenge.clientNonce !== clientNonce ||
    !nonce(challenge.serverNonce) ||
    challenge.instanceId !== identity.instanceId ||
    challenge.dataDirHash !== identity.dataDirHash ||
    challenge.ownerEpoch !== identity.ownerEpoch ||
    challenge.protocolVersion !== 1 ||
    !matches(key, challengeBody, mac)
  )
    throw new Error('DAEMON_AUTHENTICATION_FAILED');
  const body = {
    kind: 'request',
    ...identity,
    clientNonce,
    serverNonce: challenge.serverNonce,
    requestId,
    method,
    params: params ?? null,
    ...(options.responseMode ? { responseMode: options.responseMode } : {}),
  };
  const readResponse = (bytes: Uint8Array) => {
    const response = decode(bytes);
    const { mac: responseMac, ...responseBody } = response;
    if (
      response.kind !== 'response' ||
      response.requestId !== requestId ||
      response.clientNonce !== clientNonce ||
      response.instanceId !== identity.instanceId ||
      response.ownerEpoch !== identity.ownerEpoch ||
      response.dataDirHash !== identity.dataDirHash ||
      response.protocolVersion !== 1 ||
      !matches(key, responseBody, responseMac)
    )
      throw new Error('DAEMON_RESPONSE_AUTHENTICATION_FAILED');
    return response;
  };
  let response = readResponse(
    await transport(Buffer.from(JSON.stringify({ ...body, mac: signature(key, body) }))),
  );
  let waitMs = 10;
  while (response.pending === true) {
    if (Date.now() >= deadline)
      throw Object.assign(
        new Error('Local result confirmation timed out; query the original mutation identity.'),
        { code: 'RESULT_UNKNOWN' },
      );
    await delay(waitMs);
    waitMs = Math.min(250, waitMs * 2);
    const poll = { kind: 'poll', ...identity, clientNonce, requestId };
    response = readResponse(
      await transport(Buffer.from(JSON.stringify({ ...poll, mac: signature(key, poll) }))),
    );
  }
  if (response.error) {
    const failure = response.error as { code: string; message: string };
    throw Object.assign(new Error(failure.message), { code: failure.code });
  }
  return response.result as T;
}
