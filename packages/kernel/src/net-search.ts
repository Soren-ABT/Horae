import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import { NET_LIMITS, NetSearchInputSchema, type NetSearchResult } from '../../contracts/src/net.js';
import { WEB_SEARCH_HOST, WEB_SEARCH_RESULT_BYTES } from '../../contracts/src/web-search.js';
import { readNetworkBody } from './net-fetch.js';

const ResponseSchema = z.object({
  type: z.literal('search'),
  query: z.object({ more_results_available: z.boolean().optional() }).optional(),
  web: z
    .object({
      results: z
        .array(
          z.object({
            url: z.string(),
            title: z.string(),
            description: z.string().nullish(),
          }),
        )
        .max(100),
    })
    .nullish(),
});

function sourceUrl(value: string): string | null {
  const url = URL.parse(value);
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.length > NET_LIMITS.url
  )
    return null;
  return url.href;
}

export async function searchPublicWeb(
  raw: unknown,
  credential: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal; now?: () => string } = {},
): Promise<NetSearchResult> {
  const input = NetSearchInputSchema.parse(raw);
  if (!credential)
    throw new HoraeError('NET_SEARCH_NOT_CONFIGURED', 'The search provider requires a credential');
  if (input.query.split(/\s+/u).length > 75)
    throw new HoraeError('NET_SEARCH_QUERY_LIMIT', 'The search provider accepts at most 75 words');
  const url = new URL('https://' + WEB_SEARCH_HOST + '/res/v1/web/search');
  url.search = new URLSearchParams({
    q: input.query,
    count: String(input.limit),
    result_filter: 'web',
    text_decorations: 'false',
    spellcheck: 'false',
  }).toString();
  const timeout = AbortSignal.timeout(NET_LIMITS.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const response = await (options.fetch ?? fetch)(url, {
    redirect: 'error',
    signal,
    headers: { Accept: 'application/json', 'X-Subscription-Token': credential },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HoraeError(
      response.status === 401 || response.status === 403
        ? 'NET_SEARCH_AUTHENTICATION'
        : response.status === 429
          ? 'NET_SEARCH_RATE_LIMIT'
          : 'NET_SEARCH_PROVIDER_ERROR',
      'The search provider rejected the request',
    );
  }
  const maxBytes = 256 * 1024;
  const bytes = await readNetworkBody(response, maxBytes, signal);
  if (bytes.length > maxBytes)
    throw new HoraeError('NET_RESPONSE_TOO_LARGE', 'Search response exceeds its byte limit');
  const data = ResponseSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  const result: NetSearchResult = {
    provider: 'brave',
    query: input.query,
    fetchedAt: options.now?.() ?? new Date().toISOString(),
    results: [],
    truncated: data.query?.more_results_available === true,
  };
  const seen = new Set<string>();
  for (const item of data.web?.results ?? []) {
    const href = sourceUrl(item.url);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const description = item.description ?? '';
    const hit = {
      url: href,
      title: item.title.slice(0, 512),
      snippet: description.slice(0, 2_048),
    };
    if (
      result.results.length === input.limit ||
      Buffer.byteLength(JSON.stringify([...result.results, hit])) > WEB_SEARCH_RESULT_BYTES - 4_096
    ) {
      result.truncated = true;
      break;
    }
    result.truncated ||=
      hit.title.length < item.title.length || hit.snippet.length < description.length;
    result.results.push(hit);
  }
  return result;
}
