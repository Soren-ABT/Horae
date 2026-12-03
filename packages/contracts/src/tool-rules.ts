import { z } from 'zod';
import { ProjectPathSchema } from './project.js';

const ToolName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/)
  .max(96);
const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const ToolRuleScopeSchema = z.enum(['DEVICE', 'PROJECT', 'TASK']);
const PathTools = new Set([
  'project.list',
  'project.read',
  'project.search',
  'workspace.list',
  'workspace.read',
  'workspace.search',
  'workspace.edit',
  'workspace.run',
]);
const ApprovalTools = new Set(['workspace.edit', 'workspace.run', 'objects.transform']);
const Selector = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('path'),
    pattern: z
      .string()
      .refine(
        (value) =>
          value === '**' || ProjectPathSchema.safeParse(value.replace(/\/\*\*$/, '')).success,
      ),
  }),
  z.strictObject({
    kind: z.enum(['argv', 'argv-prefix']),
    words: z
      .array(
        z
          .string()
          .max(4096)
          .refine((word) => !word.includes('\0')),
      )
      .min(1)
      .max(64)
      .refine((words) => !!words[0]),
  }),
]);
export const ToolRuleSchema = z
  .strictObject({
    action: z.enum(['DENY', 'OBSERVE', 'ASK', 'ALLOW']),
    tool: ToolName,
    selector: Selector.optional(),
  })
  .refine(
    (rule) =>
      !rule.selector ||
      (rule.selector.kind === 'path' ? PathTools.has(rule.tool) : rule.tool === 'workspace.run'),
    'The tool does not declare this kind of input',
  )
  .refine(
    (rule) => (rule.action !== 'ASK' && rule.action !== 'ALLOW') || ApprovalTools.has(rule.tool),
    'The tool does not support effect approval',
  );
export const ToolRuleLayerSchema = z.strictObject({
  scope: ToolRuleScopeSchema,
  ownerId: z.string().min(1).max(128),
  revision: Revision,
  rules: z.array(ToolRuleSchema).max(32),
});
export const ToolRuleEditSchema = z.strictObject({
  scope: ToolRuleScopeSchema,
  expectedRevision: Revision,
  text: z.string().max(4_096),
});
export const ToolRuleViewSchema = z.strictObject({
  version: z.literal(1),
  layers: z.array(ToolRuleLayerSchema).min(2).max(3),
  deniedTools: z.array(ToolName).max(96),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

export type ToolRule = z.infer<typeof ToolRuleSchema>;
export type ToolRuleLayer = z.infer<typeof ToolRuleLayerSchema>;
export type ToolRuleEdit = z.infer<typeof ToolRuleEditSchema>;
export type ToolRuleScope = z.infer<typeof ToolRuleScopeSchema>;
export type ToolRuleView = z.infer<typeof ToolRuleViewSchema>;

type ParseToolRulesResult =
  { ok: true; rules: ToolRule[] } | { ok: false; line: number; reason: 'SYNTAX' | 'RULE_LIMIT' };

function ruleWithoutComment(raw: string): string {
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (char === '#' && !quoted) return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function readSelector(kind: string, input: string): unknown {
  if (kind === 'path') return { kind, pattern: input.startsWith('"') ? JSON.parse(input) : input };
  return { kind, words: JSON.parse(input) };
}

export function formatToolRule(rule: ToolRule): string {
  const base = `${rule.action.toLowerCase()} ${rule.tool}`;
  const selector = rule.selector;
  if (!selector) return base;
  if (selector.kind === 'path') {
    const pattern = /^\s|#/.test(selector.pattern)
      ? JSON.stringify(selector.pattern)
      : selector.pattern;
    return `${base} path ${pattern}`;
  }
  return `${base} ${selector.kind} ${JSON.stringify(selector.words)}`;
}

/** Rules can match a tool, its declared paths, or its literal argument vector. */
export function parseToolRules(text: string): ParseToolRulesResult {
  const rules = new Map<string, ToolRule>();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = ruleWithoutComment(raw);
    if (!line) continue;
    const match =
      /^(deny|observe|ask|allow)[ \t]+([^ \t]+)(?:[ \t]+(path|argv|argv-prefix)[ \t]+(.+))?$/.exec(
        line,
      );
    if (!match) return { ok: false, line: index + 1, reason: 'SYNTAX' };
    let selector: unknown;
    try {
      if (match[3]) selector = readSelector(match[3], match[4]!);
    } catch {
      return { ok: false, line: index + 1, reason: 'SYNTAX' };
    }
    const parsed = ToolRuleSchema.safeParse({
      action: match[1]!.toUpperCase(),
      tool: match[2],
      ...(selector === undefined ? {} : { selector }),
    });
    if (!parsed.success) return { ok: false, line: index + 1, reason: 'SYNTAX' };
    const key = formatToolRule(parsed.data);
    rules.delete(key);
    rules.set(key, parsed.data);
    if (rules.size > 32) return { ok: false, line: index + 1, reason: 'RULE_LIMIT' };
  }
  return { ok: true, rules: [...rules.values()] };
}
