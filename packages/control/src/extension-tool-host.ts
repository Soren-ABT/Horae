import { Ajv } from 'ajv';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  ExternalMcpCallSchema,
  type ExternalMcpCall,
  type ExternalMcpPluginConfig,
  type ExternalMcpResult,
} from '../../contracts/src/external-mcp.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { extensionTools } from '../../kernel/src/extension-tools.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { executeExtension } from './extension-sandbox.js';

type Registration = ReturnType<typeof extensionTools>;

export class ExtensionToolHost {
  constructor(
    private readonly client: Pick<KernelClient, 'request'>,
    private readonly artifacts: Pick<ArtifactStore, 'read'>,
  ) {}

  async catalog(config: ExternalMcpPluginConfig) {
    return (await this.read(config)).catalog;
  }

  async call(
    config: ExternalMcpPluginConfig,
    raw: ExternalMcpCall,
    signal: AbortSignal | undefined,
    beforeCall: () => Promise<void>,
  ): Promise<ExternalMcpResult> {
    const call = ExternalMcpCallSchema.parse(raw);
    if (Buffer.byteLength(canonicalJson(call.arguments)) > 32_768)
      throw new HoraeError('MCP_ARGUMENT_LIMIT', 'Tool arguments exceed 32 KiB');
    const registered = await this.read(config);
    const tool = registered.catalog.tools.find(
      ({ name, permitted }) => permitted && name === call.tool,
    );
    const module = registered.modules.find(({ name }) => name === call.tool)?.module;
    if (registered.catalog.catalogHash !== call.catalogHash || !tool || !module)
      throw new HoraeError('MCP_CATALOG_CHANGED', 'The plugin tool registration changed');
    const check = new Ajv({ strict: false, ownProperties: true }).compile(tool.inputSchema);
    if (!check(call.arguments))
      throw new HoraeError(
        'PLUGIN_TOOL_ARGUMENTS',
        'The arguments do not match the registered tool schema',
      );
    await beforeCall();
    const result = await executeExtension(
      this.artifacts,
      { packageHash: registered.source.packageHash, module },
      { kind: 'tool', name: call.tool, arguments: call.arguments },
      { timeoutMs: config.timeoutMs, ...(signal ? { signal } : {}) },
    );
    const bytes = Buffer.from(
      canonicalJson({
        content: [
          { type: 'text', text: typeof result === 'string' ? result : canonicalJson(result) },
        ],
        structuredContent:
          result && typeof result === 'object' && !Array.isArray(result) ? result : null,
      }),
    );
    const limit = 12 * 1024;
    return {
      version: 1,
      serverId: config.id,
      tool: call.tool,
      catalogHash: call.catalogHash,
      status: 'SUCCEEDED',
      assurance: 'NOT_PROVEN',
      text: new TextDecoder().decode(bytes.subarray(0, limit), { stream: bytes.length > limit }),
      truncated: bytes.length > limit,
    };
  }

  private read(config: ExternalMcpPluginConfig): Promise<Registration> {
    return this.client.request('extensions.tools', config);
  }
}
