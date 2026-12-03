import { Buffer } from 'node:buffer';
import { createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { z } from 'zod';
import {
  GatewayCredentialsSchema,
  GatewayEventSchema,
  type GatewayCredentials,
  type GatewayReceipt,
  type GatewayRoute,
} from '../../contracts/src/gateway.js';
import { HttpFailure } from './control-http.js';

const headers = z.record(z.string(), z.string().max(256));
export const gatewayIngress = z.strictObject({
  routeId: z.string().min(1).max(128),
  data: z.string().max(90_000),
  headers,
});
export const gatewayHeaders = new Set([
  'x-horae-delivery',
  'x-horae-timestamp',
  'x-horae-signature',
  'x-telegram-bot-api-secret-token',
  'x-slack-request-timestamp',
  'x-slack-signature',
  'x-signature-timestamp',
  'x-signature-ed25519',
]);
type Headers = z.infer<typeof headers>;
type Event = z.output<typeof GatewayEventSchema>;
type Decoded = { event: Event; token: string | null; response: Record<string, unknown> };
const ack = { ok: true };
const ignored = { ok: true, ignored: true };
const unauthorized = () =>
  new HttpFailure(401, 'GATEWAY_INVALID_SIGNATURE', 'Webhook authentication failed.');

export function validateGatewayConfig(
  config: Pick<GatewayRoute, 'source' | 'trigger' | 'schedules' | 'reply'>,
  credentials: GatewayCredentials,
) {
  const source = config.source?.platform;
  if (
    !!source !== !!config.trigger ||
    (!source && (!config.schedules.length || config.reply)) ||
    (source === 'webhook' && config.reply)
  )
    throw new Error('GATEWAY_INVALID_CONFIG');
  if (source) {
    const valid =
      source === 'discord'
        ? /^[a-f0-9]{64}$/iu
        : source === 'telegram'
          ? /^[A-Za-z0-9_-]{16,256}$/u
          : /^[\x21-\x7e]{16,256}$/u;
    if (!credentials.signature || !valid.test(credentials.signature))
      throw new Error('GATEWAY_SIGNATURE_REQUIRED');
  }
  const outputs = new Set(config.schedules.map(({ destination }) => destination.platform));
  if (config.reply && (source === 'slack' || source === 'telegram')) outputs.add(source);
  if ([...outputs].some((target) => !credentials[target]))
    throw new Error('GATEWAY_DELIVERY_CREDENTIAL_REQUIRED');
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const key = (value: unknown) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : '';
const timestamp = (header: string | undefined) => {
  if (
    !header ||
    !/^\d{1,13}$/u.test(header) ||
    Math.abs(Date.now() - Number(header) * 1000) > 300_000
  )
    throw unauthorized();
  return header;
};
function equals(expected: string, actual = ''): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authenticate(
  platform: NonNullable<GatewayRoute['source']>['platform'],
  secret: string,
  raw: Buffer,
  header: Headers,
) {
  if (platform === 'telegram') {
    if (!equals(secret, header['x-telegram-bot-api-secret-token'])) throw unauthorized();
    return;
  }
  if (platform === 'discord') {
    const ts = timestamp(header['x-signature-timestamp']);
    const signature = header['x-signature-ed25519'] ?? '';
    if (!/^[a-f0-9]{128}$/iu.test(signature)) throw unauthorized();
    const der = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(secret, 'hex'),
    ]);
    const publicKey = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (
      !verify(null, Buffer.concat([Buffer.from(ts), raw]), publicKey, Buffer.from(signature, 'hex'))
    )
      throw unauthorized();
    return;
  }
  const slack = platform === 'slack';
  const ts = timestamp(header[slack ? 'x-slack-request-timestamp' : 'x-horae-timestamp']);
  const delivery = header['x-horae-delivery'];
  if (!slack && !/^[A-Za-z0-9_.:@-]{1,128}$/u.test(delivery ?? '')) throw unauthorized();
  const hash = createHmac('sha256', secret)
    .update(slack ? `v0:${ts}:` : `v1:${ts}:${delivery}:`)
    .update(raw)
    .digest('hex');
  if (
    !equals(
      `${slack ? 'v0' : 'v1'}=${hash}`,
      header[slack ? 'x-slack-signature' : 'x-horae-signature'],
    )
  )
    throw unauthorized();
}

function accepted(
  input: Partial<Event>,
  users: string[],
  token: string | null = null,
): Decoded | { response: Record<string, unknown> } {
  if (!input.userId || !users.includes(input.userId)) return { response: ignored };
  const event = GatewayEventSchema.safeParse(input);
  return event.success
    ? { event: event.data, token, response: token ? { type: 5 } : ack }
    : { response: ignored };
}

export function decodeGatewayEvent(
  route: GatewayRoute,
  secret: string,
  raw: Buffer,
  header: Headers,
): Decoded | { response: Record<string, unknown> } {
  const source = route.source;
  if (!route.active || !source || !route.trigger)
    throw new HttpFailure(404, 'GATEWAY_ROUTE_NOT_FOUND', 'Webhook route is unavailable.');
  authenticate(source.platform, secret, raw, header);
  let data: Record<string, unknown>;
  try {
    data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
  } catch {
    throw new HttpFailure(400, 'INVALID_JSON', 'Webhook body is not valid JSON.');
  }
  if (source.platform === 'webhook') {
    if (data.source !== source.source) return { response: ignored };
    return accepted(
      {
        eventId: header['x-horae-delivery']!,
        userId: key(data.userId),
        conversationId: source.source,
        text: key(data.text),
      },
      source.users,
    );
  }
  if (source.platform === 'slack') {
    if (
      data.type === 'url_verification' &&
      typeof data.challenge === 'string' &&
      data.challenge.length <= 256
    )
      return { response: { challenge: data.challenge } };
    const event = record(data.event);
    if (
      data.type !== 'event_callback' ||
      data.team_id !== source.teamId ||
      event.channel !== source.channelId ||
      !['app_mention', 'message'].includes(key(event.type)) ||
      event.bot_id ||
      event.subtype
    )
      return { response: ignored };
    return accepted(
      {
        eventId: key(data.event_id),
        userId: key(event.user),
        conversationId: source.channelId,
        threadId: key(event.thread_ts || event.ts) || null,
        text: key(event.text),
      },
      source.users,
    );
  }
  if (source.platform === 'telegram') {
    const message = record(data.message);
    const user = record(message.from);
    if (key(record(message.chat).id) !== source.chatId || user.is_bot !== false)
      return { response: ignored };
    return accepted(
      {
        eventId: key(data.update_id),
        userId: key(user.id),
        conversationId: source.chatId,
        threadId: key(message.message_thread_id) || null,
        text: key(message.text),
      },
      source.users,
    );
  }
  if (data.type === 1) return { response: { type: 1 } };
  const command = record(data.data);
  if (
    data.type !== 2 ||
    data.application_id !== source.applicationId ||
    data.guild_id !== source.guildId ||
    (data.channel_id ?? record(data.channel).id) !== source.channelId ||
    command.name !== source.command
  )
    return {
      response: { type: 4, data: { content: 'This command is unavailable here.', flags: 64 } },
    };
  const user = record(record(data.member).user);
  if (user.bot || !source.users.includes(key(user.id)))
    return {
      response: {
        type: 4,
        data: { content: 'This command is unavailable for this identity.', flags: 64 },
      },
    };
  const options = Array.isArray(command.options) ? command.options.map(record) : [];
  const token =
    typeof data.token === 'string' && /^[A-Za-z0-9_.~-]{16,512}$/u.test(data.token)
      ? data.token
      : null;
  const text = options.find((option) => option.name === 'prompt' && option.type === 3)?.value;
  if (typeof text !== 'string' || !text.trim() || !token)
    return {
      response: {
        type: 4,
        data: { content: 'Provide a prompt to start a Horae task.', flags: 64 },
      },
    };
  return accepted(
    {
      eventId: key(data.id),
      userId: key(user.id),
      conversationId: source.channelId,
      text,
      expiresAt: Number(header['x-signature-timestamp']) * 1000 + 15 * 60_000,
    },
    source.users,
    token,
  );
}

export const readGatewayCredentials = (secret: string) =>
  GatewayCredentialsSchema.parse(JSON.parse(secret));

type Delivery = {
  url: string;
  method: 'POST' | 'PATCH';
  token?: string;
  body: Record<string, unknown>;
};
function truncated(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1);
  return prefix.replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

export function deliveryRequest(
  receipt: GatewayReceipt,
  route: GatewayRoute,
  credentials: GatewayCredentials,
  interaction: string | null,
): Delivery {
  const destination = receipt.destination;
  const event = receipt.event;
  const output = receipt.output;
  if (!destination || !output) throw new Error('GATEWAY_NO_OUTPUT');
  const kind = destination.kind === 'event' ? route.source?.platform : destination.kind;
  if (kind === 'telegram' && credentials.telegram) {
    const chat_id = destination.kind === 'telegram' ? destination.chatId : event?.conversationId;
    if (!chat_id) throw new Error('GATEWAY_INVALID_DESTINATION');
    return {
      url: `https://api.telegram.org/bot${credentials.telegram}/sendMessage`,
      method: 'POST',
      body: {
        chat_id,
        text: truncated(output, 4096),
        link_preview_options: { is_disabled: true },
        ...(event?.threadId ? { message_thread_id: Number(event.threadId) } : {}),
      },
    };
  }
  if (kind === 'slack' && credentials.slack) {
    const channel = destination.kind === 'slack' ? destination.channelId : event?.conversationId;
    if (!channel) throw new Error('GATEWAY_INVALID_DESTINATION');
    return {
      url: 'https://slack.com/api/chat.postMessage',
      method: 'POST',
      token: `Bearer ${credentials.slack}`,
      body: {
        channel,
        text: truncated(output, 4000),
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
        ...(event?.threadId ? { thread_ts: event.threadId } : {}),
      },
    };
  }
  if (kind === 'discord') {
    const body = { content: truncated(output, 2000), allowed_mentions: { parse: [] } };
    if (destination.kind === 'discord' && credentials.discord)
      return {
        url: `https://discord.com/api/v10/channels/${destination.channelId}/messages`,
        method: 'POST',
        token: `Bot ${credentials.discord}`,
        body,
      };
    if (
      route.source?.platform === 'discord' &&
      interaction &&
      event?.expiresAt &&
      event.expiresAt > Date.now()
    )
      return {
        url: `https://discord.com/api/v10/webhooks/${route.source.applicationId}/${encodeURIComponent(interaction)}/messages/@original`,
        method: 'PATCH',
        body,
      };
    throw new Error('GATEWAY_INTERACTION_EXPIRED');
  }
  throw new Error('GATEWAY_INVALID_DESTINATION');
}

export type DeliveryOutcome = {
  outcome: 'DELIVERED' | 'FAILED' | 'UNKNOWN' | 'RETRY';
  externalId: string | null;
  reason: string | null;
  delayMs: number;
};

async function responseJson(response: Response) {
  const stream = response.body?.getReader();
  if (!stream) return {};
  const body: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) return {};
      body.push(value);
    }
    return record(JSON.parse(Buffer.concat(body).toString('utf8')));
  } catch {
    return {};
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

export async function deliverGateway(
  request: Delivery,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<DeliveryOutcome> {
  const result = (
    outcome: DeliveryOutcome['outcome'],
    reason: string | null,
    externalId: string | null = null,
    delayMs = 0,
  ) => ({ outcome, reason, externalId, delayMs });
  try {
    const response = await fetcher(request.url, {
      method: request.method,
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        ...(request.token ? { authorization: request.token } : {}),
      },
      body: JSON.stringify(request.body),
    });
    const value = await responseJson(response);
    if (response.status === 429 || value.error === 'ratelimited') {
      const seconds = Number(
        response.headers.get('retry-after') ??
          record(value.parameters).retry_after ??
          value.retry_after ??
          2,
      );
      return result(
        'RETRY',
        'GATEWAY_RATE_LIMITED',
        null,
        Number.isFinite(seconds) ? Math.ceil(Math.max(1, Math.min(seconds, 3600)) * 1000) : 2000,
      );
    }
    if (response.status === 408 || response.status >= 500)
      return result('UNKNOWN', 'GATEWAY_DELIVERY_UNCONFIRMED');
    if (!response.ok || value.ok === false) return result('FAILED', 'GATEWAY_DELIVERY_REJECTED');
    const id = key(value.id ?? value.ts ?? record(value.result).message_id);
    if (!id || id.length > 256) return result('UNKNOWN', 'GATEWAY_RECEIPT_MISSING');
    return result('DELIVERED', null, id);
  } catch {
    return result('UNKNOWN', 'GATEWAY_DELIVERY_UNCONFIRMED');
  }
}
