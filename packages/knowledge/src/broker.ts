import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstatSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/client';
import { DEFAULT_INHERITED_ENV_VARS } from '@modelcontextprotocol/client/stdio';
import { withMcpStdioSession } from './mcp-stdio-session.js';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { ArtifactStore } from '../../storage/src/artifacts.js';
import {
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_PROTOCOL,
  KnowledgeBindingSchema,
  KnowledgeRankingSchema,
  KnowledgeToolCallSchema,
  KnowledgeToolResultSchema,
  type KnowledgeBinding,
  type KnowledgeRanking,
  type KnowledgeCatalog,
  type KnowledgeToolCall,
  type KnowledgeToolResult,
} from '../../contracts/src/knowledge.js';
import { verifyKnowledgeWireTools } from './catalog.js';
import { loadKnowledgeGeneration } from './corpus.js';

const REQUEST_TIMEOUT_MS = 15_000,
  LIFETIME_MS = 45_000;
function environment(): Record<string, string> {
  const env = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((key) => [key, '']));
  for (const key of ['SYSTEMROOT', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]!;
  // Electron's packaged runtime is the fixed trusted executable too; no shell or user-supplied command.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}
export interface KnowledgeServiceOptions {
  signal?: AbortSignal;
  documentIds?: string[];
  ranking?: KnowledgeRanking;
}
async function withService<T>(
  dataDir: string,
  generationHash: string,
  action: (client: Client, signal: AbortSignal) => Promise<T>,
  options: KnowledgeServiceOptions = {},
  expectedCollectionId?: string,
): Promise<T> {
  options.signal?.throwIfAborted();
  const generation = loadKnowledgeGeneration(dataDir, generationHash);
  if (expectedCollectionId !== undefined && generation.collectionId !== expectedCollectionId)
    throw new Error('KNOWLEDGE_COLLECTION_MISMATCH');
  const server = fileURLToPath(new URL('./server.js', import.meta.url));
  if (!lstatSync(server).isFile()) throw new Error('KNOWLEDGE_SERVICE_BUILD_REQUIRED');
  const scopeArtifacts = options.documentIds === undefined ? undefined : new ArtifactStore(dataDir);
  try {
    const scopeHash = scopeArtifacts?.put(
      canonicalJson({
        version: 1,
        generationHash,
        documentIds: KnowledgeBindingSchema.shape.documentIds.parse(options.documentIds),
      }),
    ).hash;
    const launch = {
      command: process.execPath,
      args: [
        server,
        '--artifacts',
        resolve(dataDir, 'artifacts'),
        '--generation',
        generationHash,
        ...(scopeHash ? ['--scope', scopeHash] : []),
        ...(options.ranking && options.ranking !== 'standard-v1'
          ? ['--' + KnowledgeRankingSchema.parse(options.ranking)]
          : []),
      ],
      cwd: dirname(server),
      env: environment(),
      stderr: 'pipe',
      maxBufferSize: KNOWLEDGE_LIMITS.transportBytes,
    };
    const client = new Client(
      { name: 'horae-knowledge-broker', version: '1.0.0' },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: KNOWLEDGE_PROTOCOL } },
        inputRequired: { autoFulfill: false },
        listMaxPages: 1,
        defaultCacheTtlMs: 0,
        cachePartition: generationHash,
      },
    );
    return await withMcpStdioSession(
      client,
      { ...launch, stderr: 'pipe' },
      {
        requestMs: REQUEST_TIMEOUT_MS,
        lifetimeMs: LIFETIME_MS,
        domain: 'KNOWLEDGE',
        ...(options.signal ? { signal: options.signal } : {}),
      },
      async (client, signal) => {
        const info = client.getServerVersion();
        const capabilities = client.getServerCapabilities();
        if (
          info?.name !== 'horae-builtin-knowledge' ||
          info.version !== '1.0.0' ||
          !capabilities?.tools ||
          Object.keys(capabilities).some((key) => key !== 'tools')
        )
          throw new Error('KNOWLEDGE_SERVICE_PROFILE_MISMATCH');
        return action(client, signal);
      },
    );
  } finally {
    scopeArtifacts?.close();
  }
}
async function catalog(client: Client, signal: AbortSignal): Promise<KnowledgeCatalog> {
  const response = await client.listTools(undefined, {
    signal,
    timeout: REQUEST_TIMEOUT_MS,
    maxTotalTimeout: REQUEST_TIMEOUT_MS,
    cacheMode: 'bypass',
  });
  if (response.nextCursor) throw new Error('KNOWLEDGE_CATALOG_PAGINATION_REJECTED');
  return verifyKnowledgeWireTools(response.tools);
}
export async function probeKnowledgeService(
  dataDir: string,
  generationHash: string,
  options: KnowledgeServiceOptions = {},
): Promise<KnowledgeCatalog> {
  return withService(dataDir, generationHash, catalog, options);
}
export async function executeKnowledgeTool(
  dataDir: string,
  rawBinding: KnowledgeBinding,
  rawCall: KnowledgeToolCall,
  options: KnowledgeServiceOptions = {},
): Promise<KnowledgeToolResult> {
  const binding = KnowledgeBindingSchema.parse(rawBinding),
    call = KnowledgeToolCallSchema.parse(rawCall);
  return withService(
    dataDir,
    binding.generationHash,
    async (client, signal) => {
      const discovered = await catalog(client, signal);
      if (discovered.catalogHash !== binding.catalogHash)
        throw new Error('KNOWLEDGE_CATALOG_MISMATCH');
      const response = await client.callTool(
        { name: call.name, arguments: call.arguments },
        {
          signal,
          timeout: REQUEST_TIMEOUT_MS,
          maxTotalTimeout: REQUEST_TIMEOUT_MS,
          resetTimeoutOnProgress: false,
        },
      );
      const result = KnowledgeToolResultSchema.parse(response.structuredContent);
      // SDK's pinned modern codec validates resultType on the wire, then strips it from CallToolResult.
      if (
        response.isError !== (result.status === 'ERROR') ||
        response.content.length !== 1 ||
        response.content[0]?.type !== 'text' ||
        response.content[0].text !== canonicalJson(result)
      )
        throw new Error('KNOWLEDGE_RESULT_ENVELOPE_MISMATCH');
      if (
        result.collectionId !== binding.collectionId ||
        result.generationHash !== binding.generationHash
      )
        throw new Error('KNOWLEDGE_RESULT_SCOPE_MISMATCH');
      return result; // The task actor independently validates evidence at acceptance.
    },
    {
      ...options,
      ...(binding.documentIds === undefined ? {} : { documentIds: binding.documentIds }),
    },
    binding.collectionId,
  );
}
