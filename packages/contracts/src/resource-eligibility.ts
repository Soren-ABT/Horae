import { backendUsesLoopback, hasModelCredentials, plainOpenAI } from './model-backend.js';
import type {
  ApiConnectionRecord,
  ApiConnectionSummary,
  ModelEntrySummary,
  ResourceRole,
} from './model-resources.js';

type Connection = ApiConnectionRecord | ApiConnectionSummary;
type Entry = Pick<ModelEntrySummary, 'capabilities' | 'enabled'> & { deleted?: boolean };

/** Only these bindings expose the OpenAI embeddings route directly. */
export function supportsEmbedding(
  api: {
    provider: Connection['provider'];
    backend?: Connection['backend'];
    endpoint?: string | undefined;
    baseUrl?: string | undefined;
  },
  sendInputType = false,
) {
  if (sendInputType)
    return (
      api.provider === 'openai' &&
      api.backend?.kind === 'openai-chat' &&
      backendUsesLoopback(api.backend, api.endpoint ?? api.baseUrl)
    );
  return (
    plainOpenAI(api.provider, api.backend) ||
    (api.provider === 'openai' && api.backend?.kind === 'ollama')
  );
}

/** Static checks shared by the directory, pool editor and task snapshot. Quotas are checked at dispatch. */
export function resourceConnectionIssue(
  role: ResourceRole | 'CHAT',
  api: Connection | null | undefined,
) {
  if (!api || ('deleted' in api && api.deleted)) return 'API_REMOVED';
  if (!api.enabled) return 'API_DISABLED';
  if (!('hasCredential' in api ? api.hasCredential : hasModelCredentials(api)))
    return 'CREDENTIAL_MISSING';
  if (role === 'EMBEDDING' && !supportsEmbedding(api)) return 'EMBEDDING_PROVIDER_UNSUPPORTED';
  if (role === 'VISION' && api.backend?.kind === 'copilot') return 'VISION_PROVIDER_UNSUPPORTED';
  return null;
}

export function resourceRoleIssue(
  role: ResourceRole | 'CHAT',
  model: Entry | null | undefined,
  api: Connection | null | undefined,
) {
  if (!model || model.deleted) return 'MODEL_REMOVED';
  if (!model.enabled) return 'MODEL_DISABLED';
  const issue = resourceConnectionIssue(role, api);
  if (issue) return issue;
  if (role === 'EMBEDDING') {
    const embedding = model.capabilities.embedding;
    if (!embedding) return 'EMBEDDING_CAPABILITY_REQUIRED';
    return api && supportsEmbedding(api, embedding.sendInputType)
      ? null
      : 'EMBEDDING_PROVIDER_UNSUPPORTED';
  }
  if (!model.capabilities.structuredText) return 'STRUCTURED_TEXT_REQUIRED';
  if (role === 'VISION' && !model.capabilities.vision) return 'VISION_CAPABILITY_REQUIRED';
  return null;
}

export type ResourceRoleIssue = NonNullable<ReturnType<typeof resourceRoleIssue>>;
