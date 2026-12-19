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
async function errorDocument(response: Response) {
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > maxErrorBytes) return;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (hasDuplicateJsonKeys(text)) return;
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return;
    if (
      /"(?:usage(?:Metadata)?|cost|output|choices|content|tool_calls|candidates|output_tokens)"\s*:/i.test(
        JSON.stringify(json),
      )
    )
      return;
    return json as Record<string, unknown>;
  } finally {
    void reader.cancel().catch(() => {});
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
export async function rateLimitDelay(response: Response, now = Date.now()): Promise<number | null> {
  const { headers } = response;
  if (
    response.status !== 429 ||
    response.redirected ||
    response.bodyUsed ||
    headers.get('x-should-retry')?.toLowerCase() === 'false' ||
    headers.get('content-type')?.includes('text/event-stream') ||
    Number(headers.get('content-length')) > maxErrorBytes
  )
    return null;
  const delay = retryDelay(headers, now);
  if (delay === null) return null;
  try {
    const data = await errorDocument(response);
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
