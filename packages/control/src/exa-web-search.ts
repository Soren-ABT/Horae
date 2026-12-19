import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import { ExternalMcpHttpSchema } from '../../contracts/src/external-mcp.js';
import { NetSearchInputSchema } from '../../contracts/src/net.js';
import { EXA_SEARCH_HOST } from '../../contracts/src/web-search.js';
import { projectWebSearchResults } from '../../kernel/src/net-search.js';
import { createExternalMcpClient } from './external-mcp.js';
import { withMcpHttpSession } from './mcp-http-session.js';

const tool = 'web_search_exa';
const endpoint = new URL('https://' + EXA_SEARCH_HOST + '/mcp?tools=' + tool);
const config = ExternalMcpHttpSchema.parse({
  version: 1,
  id: 'public-web-search',
  transport: 'streamable-http',
  endpoint: endpoint.href,
  authentication: 'none',
  permittedTools: [tool],
});
const structured = z.object({
  results: z
    .array(
      z.object({
        url: z.string(),
        title: z.string().nullish(),
        highlights: z.array(z.string()).optional(),
        text: z.string().nullish(),
      }),
    )
    .max(100),
});

function legacyResults(text: string) {
  const results = text.split(/^---\s*$/mu).flatMap((block) => {
    const match = /^Title: ([^\r\n]+)\r?\nURL: (\S+)\s*$/mu.exec(block);
    if (!match) return [];
    const description = block.match(/^(?:Highlights|Text):[ \t]*([\s\S]*)$/mu)?.[1]?.trim();
    return [{ title: match[1]!, url: match[2]!, description }];
  });
  if (!results.length && !text.includes('No search results found'))
    throw new HoraeError('NET_SEARCH_PROVIDER_ERROR', 'Exa returned an unreadable search result');
  return results;
}

export async function searchExaWeb(
  raw: unknown,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
) {
  const input = NetSearchInputSchema.parse(raw);
  const result = await withMcpHttpSession(
    createExternalMcpClient(config),
    config,
    {
      fetch: async (request, init) => {
        const url = new URL(request instanceof Request ? request.url : request);
        if (url.origin !== endpoint.origin || url.pathname !== endpoint.pathname)
          throw new HoraeError('NET_SEARCH_PROVIDER_ERROR', 'Unexpected Exa endpoint');
        const response = await fetcher(request, { ...init, redirect: 'error' });
        if (response.status !== 429 && response.status !== 403 && response.status !== 401)
          return response;
        await response.body?.cancel().catch(() => {});
        throw new HoraeError(
          response.status === 429 ? 'NET_SEARCH_RATE_LIMIT' : 'NET_SEARCH_UNAVAILABLE',
          'The public Exa search service did not accept the request',
        );
      },
    },
    signal,
    (client, current) =>
      client.callTool(
        { name: tool, arguments: { query: input.query, numResults: input.limit } },
        { signal: current, timeout: config.timeoutMs, maxTotalTimeout: config.timeoutMs },
      ),
  );
  const text = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
  if (result.isError)
    throw new HoraeError(
      /\b429\b|rate.?limit|too many requests/iu.test(text)
        ? 'NET_SEARCH_RATE_LIMIT'
        : 'NET_SEARCH_PROVIDER_ERROR',
      'Exa search returned an error',
    );
  const value = structured.safeParse(result.structuredContent);
  const hits = value.success
    ? value.data.results.map((item) => ({
        title: item.title || item.url,
        url: item.url,
        description: item.highlights?.join('\n') || item.text,
      }))
    : legacyResults(text);
  return projectWebSearchResults('exa', input, hits);
}
