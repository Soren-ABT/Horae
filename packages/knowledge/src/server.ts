import { isAbsolute } from 'node:path';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  KNOWLEDGE_LIMITS,
  KnowledgeToolCallSchema,
  KnowledgeBindingSchema,
} from '../../contracts/src/knowledge.js';
import { z } from 'zod';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { getExpectedKnowledgeCatalog } from './catalog.js';
import { KnowledgeCorpus, readKnowledgeArtifact } from './corpus.js';

const args = process.argv.slice(2);
// Ranking is a process-scoped choice issued by the broker, not a tool parameter.
const ranking =
  args.at(-1) === '--research-v2'
    ? 'research-v2'
    : args.at(-1) === '--research-v1'
      ? 'research-v1'
      : 'standard-v1';
if (ranking !== 'standard-v1') args.pop();
if (
  ![4, 6].includes(args.length) ||
  args[0] !== '--artifacts' ||
  args[2] !== '--generation' ||
  !isAbsolute(args[1]!) ||
  !/^[a-f0-9]{64}$/.test(args[3]!) ||
  (args.length === 6 && (args[4] !== '--scope' || !/^[a-f0-9]{64}$/.test(args[5]!)))
)
  throw new Error('INVALID_KNOWLEDGE_SERVICE_CONFIGURATION');
const scope =
  args.length === 6
    ? z
        .strictObject({
          version: z.literal(1),
          generationHash: z.literal(args[3]!),
          documentIds: KnowledgeBindingSchema.shape.documentIds.unwrap(),
        })
        .parse(JSON.parse(readKnowledgeArtifact(args[1]!, args[5]!, 400000).toString('utf8')))
    : null;
const corpus = new KnowledgeCorpus(args[1]!, args[3]!, scope?.documentIds, ranking);
// No roots, network, sampling, elicitation, arbitrary URI reads or model-provided commands.
serveStdio(
  () => {
    const server = new McpServer(
      { name: 'horae-builtin-knowledge', version: '1.0.0' },
      { capabilities: { tools: {} }, maxToolInputElements: 8 },
    );
    for (const tool of getExpectedKnowledgeCatalog().tools) {
      server.registerTool(
        tool.name,
        { description: tool.description, inputSchema: fromJsonSchema(tool.inputSchema) },
        (input) => {
          const call = KnowledgeToolCallSchema.parse({ name: tool.name, arguments: input });
          const result = corpus.execute(call);
          return {
            resultType: 'complete' as const,
            isError: result.status === 'ERROR',
            content: [{ type: 'text' as const, text: canonicalJson(result) }],
            structuredContent: result,
          };
        },
      );
    }
    return server;
  },
  {
    legacy: 'reject',
    transport: new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: KNOWLEDGE_LIMITS.transportBytes,
    }),
    onerror: () => {
      process.exitCode = 1;
    },
  },
);
