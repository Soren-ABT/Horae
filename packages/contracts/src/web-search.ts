import { z } from 'zod';
import { NetSearchInputSchema, NetSearchResultSchema } from './net.js';
import { Hash, Id, Revision } from './user-task-shared.js';

export const WEB_SEARCH_HOST = 'api.search.brave.com';
export const DEEPSEEK_SEARCH_HOST = 'api.deepseek.com';
export const EXA_SEARCH_HOST = 'mcp.exa.ai';
export const WEB_SEARCH_RESULT_BYTES = 32_768;
export const WebSearchProviderSchema = z.enum(['public', 'deepseek', 'brave']);
export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>;
export const webSearchHosts: Record<WebSearchProvider, string> = {
  public: EXA_SEARCH_HOST,
  deepseek: DEEPSEEK_SEARCH_HOST,
  brave: WEB_SEARCH_HOST,
};

export function isOfficialDeepSeekEndpoint(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  return url?.origin === 'https://' + DEEPSEEK_SEARCH_HOST && !url.username && !url.password;
}

export const WebSearchToolCallSchema = z.strictObject({
  name: z.literal('net.search'),
  arguments: NetSearchInputSchema,
});
export type WebSearchToolCall = z.infer<typeof WebSearchToolCallSchema>;

export const WebSearchProfileSchema = z.strictObject({
  revision: Revision,
  credentialRef: z.uuid().nullable(),
});
export type WebSearchProfile = z.infer<typeof WebSearchProfileSchema>;
export const ChangeWebSearchProfileSchema = z.strictObject({
  expectedRevision: Revision.nullable(),
  credentialRef: WebSearchProfileSchema.shape.credentialRef,
});
export const ConfigureWebSearchSchema = z.strictObject({
  expectedRevision: Revision.nullable(),
  apiKey: z.string().trim().min(1).max(16_384).nullable(),
});
export type ConfigureWebSearch = z.input<typeof ConfigureWebSearchSchema>;
export interface WebSearchSettings {
  provider: 'brave';
  host: typeof WEB_SEARCH_HOST;
  revision: number | null;
  configured: boolean;
}
export const WebSearchLeaseSchema = z.strictObject({
  taskId: Id,
  requestId: Id,
  attemptId: Id,
});

export const WebSearchToolResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    name: z.literal('net.search'),
    status: z.literal('OK'),
    payload: NetSearchResultSchema,
  }),
  z.strictObject({
    name: z.literal('net.search'),
    status: z.literal('ERROR'),
    payload: z.strictObject({ code: z.string().min(1).max(96) }),
  }),
]);
export type WebSearchToolResult = z.infer<typeof WebSearchToolResultSchema>;

export const WebSearchReceiptSchema = z.strictObject({
  version: z.literal(1),
  executorVersion: z.enum(['brave-search-v1', 'deepseek-search-v1', 'exa-search-v1']),
  requestId: Id,
  attemptId: Id,
  argsHash: Hash,
  profileRevision: Revision,
  resultArtifactHash: Hash,
});

export interface WebSearchToolDescriptor {
  requestId: string;
  attemptId: string;
  argsHash: string;
  call: WebSearchToolCall;
  webSearch: { profileRevision: number } & (
    | { provider: 'brave' | 'deepseek'; credentialRef: string }
    | { provider: 'exa'; credentialRef: null }
  );
}
