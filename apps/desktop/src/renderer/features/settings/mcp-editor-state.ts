import {
  ExternalMcpConfigSchema,
  ExternalMcpHttpSchema,
  ExternalMcpStdioSchema,
  type ExternalMcpConfig,
} from '../../../../../../packages/contracts/src/external-mcp.js';
import type {
  McpServerView,
  SaveMcpServer,
} from '../../../../../../packages/contracts/src/mcp-registry.js';
import { t } from '../../i18n.js';
import { canonicalJson } from '../../../../../../packages/contracts/src/canonical-json.js';

export type EditorDraft =
  { kind: 'fields'; config: ExternalMcpConfig } | { kind: 'json'; text: string };

export function newConnection(
  id = '',
  transport: 'streamable-http' | 'stdio' = 'streamable-http',
): ExternalMcpConfig {
  const common = { version: 1, id, timeoutMs: 15000 } as const;
  return transport === 'stdio'
    ? { ...common, permittedTools: [], transport, command: '', args: [] }
    : { ...common, permittedTools: [], transport, endpoint: '', authentication: 'none' };
}

// The transport contract owns the choices. Clearing a pin removes the property
// entirely, which restores the SDK's negotiation default.
export function connectionProtocol(config: ExternalMcpConfig) {
  if (config.transport !== 'stdio' && config.transport !== 'streamable-http') return null;
  const transport = config.transport === 'stdio' ? ExternalMcpStdioSchema : ExternalMcpHttpSchema;
  const schema = transport.shape.protocolVersion.unwrap();
  const { protocolVersion, ...rest } = config;
  return {
    current: protocolVersion ?? '',
    options: schema.options.toReversed(),
    select(value: string): ExternalMcpConfig {
      if (!value) return rest;
      const parsed = schema.safeParse(value);
      return parsed.success ? { ...rest, protocolVersion: parsed.data } : config;
    },
  };
}

function configurationError(field: PropertyKey | undefined) {
  switch (field) {
    case 'id':
      return t('服务 ID 以字母或数字开头，可包含 . _ : @ -，最多 128 字符。');
    case 'endpoint':
      return t('请使用 HTTPS 地址，或本机的 HTTP 地址。');
    case 'protocolVersion':
      return t('协议版本无效。请选择服务支持的版本或使用自动协商。');
    case 'permittedTools':
      return t('最多允许 64 个工具，每个名称为 1 至 128 个字符。');
    case 'timeoutMs':
      return t('超时时间应在 250 到 60000 毫秒之间。');
    case 'args':
      return t('最多 32 个启动参数，每个参数最多 4096 个字符。');
    case 'command':
    case 'cwd':
      return t('请填写程序和工作目录的绝对路径。');
    default:
      return t('配置格式有误，请核对字段名称、传输方式和版本。');
  }
}

type ParsedDraft = { config: ExternalMcpConfig; error?: never } | { error: string; config?: never };
export function parseDraft(draft: EditorDraft, editing: McpServerView | null): ParsedDraft {
  let input: unknown;
  try {
    input = draft.kind === 'fields' ? draft.config : JSON.parse(draft.text);
  } catch {
    return { error: t('JSON 格式有误，请检查引号、逗号和括号。') };
  }
  const parsed = ExternalMcpConfigSchema.safeParse(input);
  if (!parsed.success) return { error: configurationError(parsed.error.issues[0]?.path[0]) };
  const config = parsed.data;
  if (editing && config.id !== editing.config.id) return { error: t('编辑服务时请保留服务 ID。') };
  if (new Set(config.permittedTools).size !== config.permittedTools.length)
    return { error: t('工具名称重复，请移除重复项。') };
  if (config.transport === 'stdio') {
    const isAbsolute = (path: string) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u.test(path);
    if (!isAbsolute(config.command) || (config.cwd && !isAbsolute(config.cwd)))
      return { error: configurationError('command') };
    if (/\.(?:bat|cmd|com|ps1)$/i.test(config.command))
      return { error: t('请直接指定可执行程序，不能使用脚本或批处理文件。') };
  }
  return { config };
}

export function bearerEndpoint(config?: ExternalMcpConfig) {
  if (config?.transport !== 'streamable-http' || config.authentication !== 'bearer') return null;
  return URL.parse(config.endpoint)?.href ?? null;
}

export function canKeepToken(config: ExternalMcpConfig, editing: McpServerView | null) {
  const endpoint = bearerEndpoint(config);
  return !!(
    editing?.credentialConfigured &&
    editing.status !== 'DISABLED' &&
    endpoint &&
    endpoint === bearerEndpoint(editing.config)
  );
}

export function serverChange(
  config: ExternalMcpConfig,
  token: string,
  editing: McpServerView | null,
): SaveMcpServer | null {
  const newToken = bearerEndpoint(config) && token.trim();
  if (
    editing &&
    editing.status !== 'DISABLED' &&
    !newToken &&
    configSignature(editing.config) === configSignature(config)
  )
    return null;
  return {
    config,
    expectedRevision: editing?.revision ?? null,
    ...(newToken ? { bearerToken: newToken } : {}),
  };
}

// Returning to the same allowlist must not invalidate every existing conversation grant.
function configSignature(config: ExternalMcpConfig) {
  return canonicalJson({ ...config, permittedTools: [...config.permittedTools].sort() });
}

export function toolPreview(config: ExternalMcpConfig, editing: McpServerView | null) {
  if (!editing) return { config, catalog: null };
  const identity = ({
    permittedTools: _tools,
    timeoutMs: _timeout,
    ...target
  }: ExternalMcpConfig) => canonicalJson(target);
  if (identity(config) !== identity(editing.config)) return { config, catalog: null };
  const permittedTools = [...new Set([...editing.config.permittedTools, ...config.permittedTools])];
  return { config: { ...config, permittedTools }, catalog: editing.catalog };
}
