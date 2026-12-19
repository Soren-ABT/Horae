import { z } from 'zod';
import { Sha256HexSchema as Hash } from './protocol-primitives.js';

export const AGENT_MD_MAX_BYTES = 1024 * 1024;
export const AGENT_MD_INLINE_BYTES = 16 * 1024;
export const AGENT_MD_PACKET_BYTES = 24 * 1024;
export const AGENT_MD_PAGE_BYTES = 4096;
export const AGENT_MD_MAX_SECTIONS = 2048;
const Id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const AgentMdOrigin = z.enum(['builtin', 'personal']);
export const AgentMdRole = z.enum(['main', 'commander', 'worker', 'reasoning', 'context']);
export const AgentMdMode = z.enum(['general', 'coding', 'research', 'reasoning']);
const Mode = AgentMdMode;
export const AGENT_MD_SIGNALS = {
  'inspect-only': '仅解释或润色',
  'edit-requested': '需要修改',
  'verify-change': '当前修改尚无运行记录',
  'check-failed': '运行失败',
  'check-blocked': '当前无法运行检查',
  'check-scope': '核对已运行命令的覆盖范围',
  'repeat-failure': '相同操作连续失败',
  'research-compare': '需要核对研究材料',
  'research-stale': '研究材料已更新',
  'research-conflict': '证据或比较条件有冲突',
  'research-unsupported': '关键主张证据不足',
  resume: '恢复工作',
  'peer-check': '存在可交叉核查的分歧',
} as const;
export type AgentMdSignal = keyof typeof AGENT_MD_SIGNALS;
const Signals = z
  .array(z.enum(Object.keys(AGENT_MD_SIGNALS) as [AgentMdSignal, ...AgentMdSignal[]]))
  .min(1)
  .max(16);
export const AgentMdPreferencesSchema = z.strictObject({
  reply: z.string().max(2048).optional(),
  general: z.string().max(2048).optional(),
  coding: z.string().max(2048).optional(),
  research: z.string().max(2048).optional(),
  work: z.string().max(2048).optional(),
});
export type AgentMdPreferences = z.infer<typeof AgentMdPreferencesSchema>;
const PathGlob = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (s) =>
      !s.startsWith('/') && !s.includes('\\') && !s.includes(':') && !s.split('/').includes('..'),
    'Use project-relative paths with forward slashes',
  );
export const AgentMdRuleSchema = z
  .strictObject({
    id: Id,
    load: z.enum(['always', 'when', 'reference']),
    roles: z.array(AgentMdRole).min(1).max(5).optional(),
    modes: z.array(Mode).min(1).max(4).optional(),
    signals: Signals.optional(),
    tools: z
      .array(z.string().regex(/^[a-z][a-z0-9_.-]{0,95}$/))
      .min(1)
      .max(24)
      .optional(),
    paths: z.array(PathGlob).min(1).max(24).optional(),
  })
  .superRefine((rule, ctx) => {
    const filtered = !!(rule.roles || rule.modes || rule.tools || rule.paths || rule.signals);
    if ((rule.load === 'always' && filtered) || (rule.load === 'when' && !filtered))
      ctx.addIssue({ code: 'custom', message: 'always 不接受条件，when 至少需要一个条件' });
  });
export type AgentMdRule = z.infer<typeof AgentMdRuleSchema>;
const AgentMdFormat = z.enum(['horae-v1', 'markdown', 'transcript']);
export const AgentMdRefSchema = z.strictObject({
  preferenceBytes: z.int().positive().max(AGENT_MD_MAX_BYTES).optional(),
  bytes: z.int().nonnegative().optional(),
  format: AgentMdFormat.optional(),
  origin: AgentMdOrigin,
  name: z.string().min(1).max(128),
  hash: Hash,
});
export type AgentMdRef = z.infer<typeof AgentMdRefSchema>;
const Card = z.strictObject({
  origin: AgentMdOrigin,
  id: Id,
  title: z.string().max(240),
  hash: Hash,
  startByte: z.int().nonnegative(),
  endByte: z.int().nonnegative(),
});
const LoadedCard = Card.extend({
  reason: z.enum(['always', 'when', 'mention', 'heading']),
  contentHash: Hash,
  nextOffsetBytes: z.int().nonnegative().nullable(),
});
export const AgentMdManifestSchema = z.strictObject({
  version: z.literal(1),
  packetBytes: z.int().nonnegative().optional(),
  selector: z
    .strictObject({
      role: AgentMdRole,
      mode: Mode,
      tools: z.array(z.string()),
      signals: Signals.optional(),
    })
    .optional(),
  sources: z.array(AgentMdRefSchema).max(2),
  loaded: z.array(LoadedCard).max(AGENT_MD_MAX_SECTIONS * 2),
  references: z.array(Card).max(AGENT_MD_MAX_SECTIONS * 2),
});
export type AgentMdManifest = z.infer<typeof AgentMdManifestSchema>;
export const AgentMdSurfaceSchema = z.strictObject({
  manifest: AgentMdManifestSchema,
  bodies: z.array(z.string().max(AGENT_MD_INLINE_BYTES)).max(AGENT_MD_MAX_SECTIONS * 2),
});
export type AgentMdSurface = z.infer<typeof AgentMdSurfaceSchema>;
export const AgentMdReadSchema = z.strictObject({
  origin: AgentMdOrigin,
  hash: Hash,
  sectionId: Id.optional(),
  offsetBytes: z.int().nonnegative().default(0),
  maxBytes: z.int().min(4).max(AGENT_MD_PAGE_BYTES).default(AGENT_MD_PAGE_BYTES),
});
export type AgentMdRead = z.infer<typeof AgentMdReadSchema>;
export const AgentMdCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('preferences'),
    expectedRevision: z.int().nonnegative(),
    preferences: AgentMdPreferencesSchema,
  }),
  z.strictObject({
    action: z.literal('chapter'),
    expectedRevision: z.int().nonnegative(),
    id: Id,
    baseHash: Hash,
    change: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('replace'),
        content: z.string().trim().min(1).max(AGENT_MD_INLINE_BYTES),
      }),
      z.strictObject({ kind: z.literal('disable') }),
      z.strictObject({ kind: z.literal('reset') }),
    ]),
  }),
  z.strictObject({
    action: z.literal('simulate'),
    role: AgentMdRole,
    mode: Mode,
    tools: z.array(z.string().min(1).max(96)).max(128),
    paths: z.array(PathGlob).max(32),
    question: z.string().max(8192),
    signals: Signals.optional(),
  }),
  z.strictObject({ action: z.literal('get') }),
  z.strictObject({ action: z.literal('read'), origin: AgentMdOrigin }),
  z.strictObject({
    action: z.literal('preview'),
    name: z.string().trim().min(1).max(128),
    content: z.string().min(1).max(AGENT_MD_MAX_BYTES),
  }),
  z.strictObject({
    action: z.literal('save'),
    origin: AgentMdOrigin,
    expectedRevision: z.int().nonnegative(),
    name: z.string().trim().min(1).max(128),
    content: z.string().min(1).max(AGENT_MD_MAX_BYTES),
  }),
  z.strictObject({
    action: z.literal('enable'),
    expectedRevision: z.int().nonnegative(),
    enabled: z.boolean(),
  }),
  z.strictObject({ action: z.literal('remove'), expectedRevision: z.int().nonnegative() }),
  z.strictObject({ action: z.literal('restore'), expectedRevision: z.int().nonnegative() }),
]);
export type AgentMdCommand = z.infer<typeof AgentMdCommandSchema>;
export interface AgentMdSummary {
  name: string;
  hash: string;
  bytes: number;
  format: z.infer<typeof AgentMdFormat>;
  sections: Array<AgentMdRule & { title: string; bytes: number }>;
}
export interface AgentMdSettings {
  preferences?: AgentMdPreferences;
  chapters?: Array<{
    id: string;
    title: string;
    baseHash: string;
    content: string;
    factoryContent?: string;
    previouslyDisabled?: boolean;
    state: 'factory' | 'custom' | 'disabled' | 'conflict';
  }>;
  simulation?: {
    loaded: Array<{
      id: string;
      title: string;
      origin: AgentMdRef['origin'];
      reason: string;
      content: string;
    }>;
    signals: AgentMdSignal[];
    referenceCount: number;
    bodyBytes: number;
    packetBytes: number;
    duplicates: string[];
  };
  effectivePersonal?: AgentMdSummary;
  revision: number;
  enabled: boolean;
  builtin: AgentMdSummary;
  builtinModified: boolean;
  personal: AgentMdSummary | null;
  preview?: AgentMdSummary;
  editor?: { name: string; content: string };
}
