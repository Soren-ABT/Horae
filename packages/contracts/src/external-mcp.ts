import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import { PluginScopeSchema } from './extensions.js';

const LocalPath = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !/[\x00-\x1f]/u.test(value));
const ToolName = z.string().min(1).max(128);
const common = {
  version: z.literal(1),
  id: IdentifierSchema,
  protocolVersion: z.enum(['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']).optional(),
  permittedTools: z.array(ToolName).max(64).default([]),
  timeoutMs: z.number().int().min(250).max(60_000).default(15_000),
};
export const ExternalMcpStdioSchema = z.strictObject({
  ...common,
  transport: z.literal('stdio'),
  command: LocalPath,
  args: z
    .array(
      z
        .string()
        .max(4_096)
        .refine((value) => !value.includes('\0')),
    )
    .max(32)
    .default([]),
  cwd: LocalPath.optional(),
});

export const ExternalMcpHttpSchema = z.strictObject({
  ...common,
  transport: z.literal('streamable-http'),
  endpoint: z
    .string()
    .max(2_048)
    .refine((value) => {
      const url = URL.parse(value);
      if (!url || url.username || url.password || url.hash) return false;
      return (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      );
    }, 'Use HTTPS or a loopback HTTP endpoint'),
  authentication: z.enum(['none', 'bearer', 'oauth']).default('none'),
  oauthClient: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('registered'),
        id: z.string().min(1).max(512),
        redirectPort: z.number().int().min(1024).max(65535).optional(),
      }),
      z.strictObject({
        kind: z.literal('metadata'),
        url: z
          .string()
          .max(2048)
          .refine((value) => {
            const url = URL.parse(value);
            return (
              url?.protocol === 'https:' &&
              url.pathname !== '/' &&
              !url.username &&
              !url.password &&
              !url.hash
            );
          }),
      }),
    ])
    .optional(),
});
export const ExternalMcpConfigSchema = z
  .discriminatedUnion('transport', [
    z.strictObject({ ...common, transport: z.literal('builtin'), id: z.literal('arxiv') }),
    ExternalMcpStdioSchema,
    ExternalMcpHttpSchema,
    PluginScopeSchema.extend({
      version: common.version,
      id: common.id,
      timeoutMs: common.timeoutMs,
      permittedTools: common.permittedTools,
      transport: z.literal('plugin'),
      protocolVersion: z.never().optional(),
    }),
  ])
  .refine(
    (value) =>
      value.transport !== 'streamable-http' ||
      !value.oauthClient ||
      value.authentication === 'oauth',
    {
      path: ['oauthClient'],
      message: 'An OAuth client requires OAuth authentication',
    },
  );

export const ExternalMcpCallSchema = z.strictObject({
  tool: ToolName,
  catalogHash: Hash,
  arguments: z.record(z.string(), z.unknown()),
});

export type ExternalMcpConfig = z.infer<typeof ExternalMcpConfigSchema>;
export type ExternalMcpHttpConfig = z.infer<typeof ExternalMcpHttpSchema>;
export type ExternalMcpPluginConfig = Extract<ExternalMcpConfig, { transport: 'plugin' }>;
export type ExternalMcpCall = z.infer<typeof ExternalMcpCallSchema>;
export const McpAppUriSchema = z
  .string()
  .max(2048)
  .regex(/^ui:\/\/[^\s]+$/u)
  .refine((value) => {
    const url = URL.parse(value);
    return !!url?.hostname && !url.username && !url.password && !url.hash;
  });
export const McpToolUiSchema = z.object({
  resourceUri: McpAppUriSchema.optional(),
  visibility: z
    .array(z.enum(['model', 'app']))
    .min(1)
    .max(2)
    .optional(),
});
export const ExternalMcpToolSchema = z.strictObject({
  name: ToolName,
  description: z.string().max(512).nullable(),
  inputSchema: z.record(z.string(), z.unknown()),
  permitted: z.boolean(),
  ui: McpToolUiSchema.optional(),
});
export type ExternalMcpTool = z.infer<typeof ExternalMcpToolSchema>;
export const mcpToolVisible = (tool: ExternalMcpTool, consumer: 'model' | 'app'): boolean =>
  tool.ui?.visibility?.includes(consumer) ?? true;

export const MCP_APP_MIME = 'text/html;profile=mcp-app';

export const ExternalMcpCatalogSchema = z.strictObject({
  version: z.literal(1),
  serverId: IdentifierSchema,
  /** Digest of the configured endpoint and authorization identity. */
  launchHash: Hash,
  serverInfo: z.strictObject({ name: z.string().min(1).max(128), version: z.string().max(128) }),
  tools: z.array(ExternalMcpToolSchema).max(128),
  catalogHash: Hash,
});
export type ExternalMcpCatalog = z.infer<typeof ExternalMcpCatalogSchema>;
export const ExternalMcpResultSchema = z.strictObject({
  version: z.literal(1),
  serverId: IdentifierSchema,
  tool: ToolName,
  catalogHash: Hash,
  status: z.enum(['SUCCEEDED', 'FAILED']),
  assurance: z.literal('NOT_PROVEN'),
  text: z.string().max(32_768),
  truncated: z.boolean(),
});
export type ExternalMcpResult = z.infer<typeof ExternalMcpResultSchema>;
