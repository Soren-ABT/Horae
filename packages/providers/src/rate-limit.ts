import type { ProviderKind } from './types.js';
import { hasDuplicateJsonKeys } from '../../contracts/src/json-member-keys.js';

const maxErrorBytes = 16 * 1024;
const transient =
  /^(?:rate_limit(?:_error|_exceeded)?|too_many_requests|throttlingexception|throttled|ratelimitexceeded)$/i;
const hardLimit =
  /insufficient|quota[_ -]?(?:exhausted|exceeded)|exceeded your current quota|billing|credits?|balance|payment|spend|prepaid|funds|daily|monthly|per (?:day|month)|permission|forbidden|disabled|blocked|unsupported|not supported|invalid|account suspended|access denied|充值|欠费|余额|额度不足|权限|禁用|不支持|每日|每月/iu;
const temporary =
  /rate[_ -]?limit|too many requests|requests? per (?:minute|second)|tokens? per (?:minute|second)|throttl|请求过于频繁|限流/iu;

// Preserve the original response for the SDK if this is anything other than
// a small, unambiguous, pre-generation throttle response.
async function errorDocument(response: Response, signal?: AbortSignal) {
  if (signal?.aborted) return;
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', stop, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) return;
      if (done) break;
      if ((size += value.byteLength) > maxErrorBytes) return;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (hasDuplicateJsonKeys(text)) return;
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return;
    if (
      /"(?:usage(?:_?Metadata)?|cost|output|choices|content|tool_calls|candidates|(?:completion|input|output|prompt|total|billed)_?tokens|output_?text|function_?call|tool_?use)"\s*:/i.test(
        JSON.stringify(json),
      )
    )
      return;
    return json as Record<string, unknown>;
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}

function retryDelay(headers: Headers, now: number): number | null {
  let ms = 1000;
  const after = headers.get('retry-after');
  if (after !== null) {
    if (/^\d+(?:\.\d+)?$/.test(after)) ms = Number(after) * 1000;
    else if (/^[A-Za-z]{3}, .* GMT$/.test(after)) ms = Date.parse(after) - now;
    else return null;
  }
  const precise = headers.get('retry-after-ms');
  if (precise !== null) {
    if (!/^\d+$/.test(precise)) return null;
    ms = Math.max(after === null ? 0 : ms, Number(precise));
  }
  // Never shorten a server delay to fit the local deadline.
  return Number.isFinite(ms) && ms <= 30_000 ? Math.max(500, Math.ceil(ms)) : null;
}

/** Called only on the first HTTP response, before any SDK frames. Status alone
 * cannot distinguish temporary throttling from permanent quota failures. */
export async function rateLimitDelay(
  response: Response,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<number | null> {
  const { headers } = response;
  if (
    response.status !== 429 ||
    response.redirected ||
    response.bodyUsed ||
    headers.get('x-should-retry')?.toLowerCase() === 'false' ||
    headers.get('content-type')?.toLowerCase().includes('text/event-stream') ||
    Number(headers.get('content-length')) > maxErrorBytes
  )
    return null;
  const delay = retryDelay(headers, now);
  if (delay === null) return null;
  try {
    const data = await errorDocument(response, signal);
    if (!data || hardLimit.test(JSON.stringify(data))) return null;
    const error =
      data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : data;
    const awsCode = headers.get('x-amzn-errortype')?.split(':')[0];
    const codes = [error.type, error.code, error.status, error.__type, awsCode]
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.split('#').at(-1)!);
    if (
      codes.some(
        (code) =>
          !transient.test(code) &&
          !/^(?:error|requests|tokens|RESOURCE_EXHAUSTED|429)$/i.test(code),
      )
    )
      return null;
    const message = typeof data.error === 'string' ? data.error : error.message;
    const explicit = codes.some((code) => transient.test(code));
    return explicit || (typeof message === 'string' && temporary.test(message)) ? delay : null;
  } catch {
    return null;
  }
}

// Only a typed pre-stream capacity refusal. An ordinary 503, a provider
// stream error, or a Retry-After hint alone cannot prove non-execution.
export async function overloadDelay(
  response: Response,
  provider: ProviderKind,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<number | null> {
  const { status, headers } = response;
  const optIn = headers.get('x-should-retry')?.toLowerCase();
  const timing = headers.has('retry-after') || headers.has('retry-after-ms');
  if (
    provider !== 'anthropic' ||
    response.redirected ||
    response.bodyUsed ||
    (status !== 529 && !(status === 503 && timing && optIn === 'true')) ||
    (optIn !== undefined && optIn !== 'true') ||
    headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
    Number(headers.get('content-length')) > maxErrorBytes
  )
    return null;
  const delay = retryDelay(headers, now);
  if (delay === null) return null;
  try {
    const data = await errorDocument(response, signal);
    if (
      !data ||
      data.type !== 'error' ||
      Object.keys(data).some((k) => !['type', 'error', 'request_id'].includes(k)) ||
      (data.request_id !== undefined && typeof data.request_id !== 'string')
    )
      return null;
    const error = data.error;
    if (
      !error ||
      typeof error !== 'object' ||
      Array.isArray(error) ||
      Object.keys(error).some((k) => k !== 'type' && k !== 'message')
    )
      return null;
    const { type, message } = error as Record<string, unknown>;
    return type === 'overloaded_error' &&
      typeof message === 'string' &&
      !!message.trim() &&
      !hardLimit.test(message)
      ? delay
      : null;
  } catch {
    return null;
  }
}
