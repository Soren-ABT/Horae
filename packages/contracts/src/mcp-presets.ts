import { ExternalMcpConfigSchema } from './external-mcp.js';
import { z } from 'zod';
import { PaperReviewSchema, PaperStageSchema } from './paper-search.js';

const searchId = z.string().min(1).max(128);
export const scholarlyTools = {
  search_papers: {
    description:
      'Search arXiv titles and abstracts. Use concise English keywords; put the user’s research question in goal. Returns stable, one-based paper ordinals.',
    schema: z.strictObject({
      query: z.string().trim().min(1).max(512),
      goal: z.string().max(1600).optional(),
      limit: z.number().int().min(1).max(40).optional(),
    }),
  },
  recall_papers: {
    description:
      'Find previous search cards in this chat. Filter by goal, query or paper title. Supply searchId for original paper ordinals. Use nextOffset for more history or excerpts.',
    schema: z.strictObject({
      searchId: searchId.optional(),
      query: z.string().trim().max(256).optional(),
      offset: z.number().int().min(0).max(1000000).optional(),
    }),
  },
  review_papers: {
    description:
      'Attach a cited synthesis and relevance scores with reasons to an existing search. Cite [1], [2] by original ordinal. Keep ordinals stable.',
    schema: PaperReviewSchema.extend({ searchId }),
  },
  check_paper: {
    description:
      'Cross-check one paper against independent bibliographic services and other authorized search results. Distinguish matching identifiers, possible versions and topical overlap. Report query terms found in title or abstract, then assess relevance to the actual goal with review_papers.',
    schema: z.strictObject({ searchId, ordinal: z.number().int().min(1).max(40) }),
  },
  search_library: {
    description:
      'Find saved papers from the current project (or standalone chat) by title, abstract or DOI after a restart. Returns paper IDs for read_paper.',
    schema: z.strictObject({ query: z.string().max(256) }),
  },
  read_paper: {
    description:
      'Read a bounded original excerpt of a saved paper in this project. Supply a query to find passages or offsetBytes to read from a known byte position.',
    schema: z.strictObject({
      paperId: z.string().min(1).max(200),
      query: z.string().trim().min(1).max(256).optional(),
      offsetBytes: z.number().int().nonnegative().optional(),
    }),
  },
  save_paper: {
    description:
      'Save one paper to the project library by searchId and original ordinal. Fetch its available PDF. Use for a paper needed for writing or selected in conversation. An optional stage names its folder.',
    schema: z.strictObject({
      searchId,
      ordinal: z.number().int().min(1).max(40),
      stage: PaperStageSchema.optional(),
    }),
  },
  read_skill: {
    description:
      'List bundled IEEE skills with {} or read one by name. Paths are relative to that skill, including ../_shared/references. Start with SKILL.md and manifest.yaml.',
    schema: z.strictObject({
      skill: z
        .string()
        .regex(/^ieee-[a-z-]+$/)
        .optional(),
      paths: z.array(z.string().min(1).max(256)).min(1).max(12).optional(),
    }),
  },
};
export type ScholarlyTool = keyof typeof scholarlyTools;
export const mcpPresets = [
  {
    title: 'arXiv',
    config: {
      id: 'arxiv',
      transport: 'builtin',
      permittedTools: Object.keys(scholarlyTools),
      timeoutMs: 60000,
    },
  },
  {
    title: 'GitHub',
    config: {
      id: 'github',
      transport: 'streamable-http',
      endpoint: 'https://api.githubcopilot.com/mcp/readonly',
      authentication: 'bearer',
      permittedTools: [
        'search_repositories',
        'search_code',
        'get_file_contents',
        'list_commits',
        'issue_read',
        'pull_request_read',
      ],
      protocolVersion: '2025-11-25',
    },
  },
  {
    title: 'OpenAlex',
    config: {
      id: 'openalex',
      transport: 'streamable-http',
      endpoint: 'https://mcp.openalex.org/mcp',
      authentication: 'oauth',
      permittedTools: ['search_works', 'get_work', 'list_citations', 'resolve_references'],
      protocolVersion: '2025-11-25',
    },
  },
].map(({ title, config }) => ({
  title,
  researchOnlyDefault: config.id === 'arxiv' || config.id === 'openalex',
  config: ExternalMcpConfigSchema.parse({ version: 1, ...config }),
}));
