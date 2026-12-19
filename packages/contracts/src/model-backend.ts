import { z } from 'zod';

const PluginId = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
export const PluginModelBackendSchema = z.strictObject({
  kind: z.literal('plugin'),
  pluginId: PluginId,
  projectId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u)
    .nullable(),
  packageHash: z.string().regex(/^[a-f0-9]{64}$/u),
  providerName: PluginId,
  protocol: z.enum(['openai', 'anthropic', 'google']),
});

export const ModelBackendSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('openai-chat') }),
  z.strictObject({
    kind: z.literal('bedrock'),
    region: z.string().regex(/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9]\d?$/u),
    auth: z.enum(['api-key', 'aws-profile']),
    profile: z
      .string()
      .regex(/^[\w.-]{1,128}$/u)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('vertex'),
    project: z.string().regex(/^[a-z][a-z0-9-]{4,62}[a-z0-9]$/u),
    location: z.string().regex(/^(?:global|[a-z]+(?:-[a-z]+)?[1-9]\d?)$/u),
    auth: z.enum(['access-token', 'adc']),
  }),
  z.strictObject({
    kind: z.literal('copilot'),
    auth: z.enum(['github-token', 'cli-login']),
    cliPath: z.string().min(1).max(4096).optional(),
  }),
  z.strictObject({ kind: z.literal('ollama') }),
  PluginModelBackendSchema,
]);
export type ModelBackend = z.infer<typeof ModelBackendSchema>;

/** Both HTTP formats send the same API key to the same OpenAI-compatible service. */
export function plainOpenAI(provider: string, backend: ModelBackend | undefined) {
  return provider === 'openai' && (!backend || backend.kind === 'openai-chat');
}

export function backendUsesLoopback(backend: ModelBackend | undefined, endpoint?: string): boolean {
  return (
    backend?.kind === 'ollama' ||
    backend?.kind === 'plugin' ||
    (backend?.kind === 'openai-chat' &&
      !!endpoint &&
      ['localhost', '127.0.0.1', '[::1]'].includes(URL.parse(endpoint)?.hostname ?? ''))
  );
}

export function backendProvider(backend: ModelBackend) {
  switch (backend.kind) {
    case 'bedrock':
      return 'anthropic';
    case 'vertex':
      return 'google';
    case 'ollama':
    case 'copilot':
    case 'openai-chat':
      return 'openai';
    case 'plugin':
      return backend.protocol;
  }
}

export function backendUsesVault(backend: ModelBackend | undefined): boolean {
  if (!backend) return true;
  switch (backend.kind) {
    case 'openai-chat':
      return true;
    case 'bedrock':
      return backend.auth === 'api-key';
    case 'vertex':
      return backend.auth === 'access-token';
    case 'copilot':
      return backend.auth === 'github-token';
    case 'ollama':
    case 'plugin':
      return false;
  }
}

export function hasModelCredentials(value: {
  backend?: ModelBackend | undefined;
  credentialRef: string | null;
}): boolean {
  return !backendUsesVault(value.backend) || !!value.credentialRef;
}

export function fixedBackendEndpoint(backend: ModelBackend): string | null {
  switch (backend.kind) {
    case 'bedrock':
      return (
        'https://bedrock-runtime.' +
        backend.region +
        (backend.region.startsWith('cn-') ? '.amazonaws.com.cn' : '.amazonaws.com')
      );
    case 'vertex':
      return (
        'https://' +
        (backend.location === 'global' ? '' : backend.location + '-') +
        'aiplatform.googleapis.com'
      );
    case 'copilot':
      return 'https://api.github.com';
    case 'plugin':
      return 'http://127.0.0.1';
    case 'ollama':
    case 'openai-chat':
      return null;
  }
}
