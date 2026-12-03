import { z } from 'zod';
import { sideBrowserUrl } from './side-browser.js';
export { frozenModelSupportsVision as supportsBrowserAnnotation } from './model-resources.js';

export const BrowserSourceSchema = z.enum(['builtin', 'chrome', 'edge']);
export type BrowserSource = z.infer<typeof BrowserSourceSchema>;
const identity = z.string().min(1).max(128);
const label = z.string().trim().min(1).max(160);
const url = z.string().max(4096).refine(sideBrowserUrl);
const destination = z.enum(['builtin', 'system']);
export const BrowserPreferencesSchema = z.strictObject({
  control: z.boolean().default(true),
  webLinks: destination.default('builtin'),
  localLinks: destination.default('builtin'),
  fullAddress: z.boolean().default(false),
  historyAccess: z.enum(['ask', 'deny']).default('ask'),
  annotation: z.enum(['include', 'ask', 'text']).default('include'),
  askSave: z.boolean().default(false),
  siteTools: z.boolean().default(true),
  developer: z.boolean().default(false),
  profile: identity.default('work'),
  downloadDirectory: z.string().max(4096).default(''),
});
export type BrowserPreferences = z.infer<typeof BrowserPreferencesSchema>;
export function browserLinkDestination(value: string, preferences: BrowserPreferences) {
  const address = sideBrowserUrl(value);
  if (!address) throw new Error('需要 HTTP 或 HTTPS 地址');
  const host = new URL(address).hostname.toLowerCase();
  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(host);
  return local ? preferences.localLinks : preferences.webLinks;
}

export const PermissionNames = [
  'browse',
  'download',
  'upload',
  'tools',
  'camera',
  'microphone',
] as const;
export const RuleSchema = z.strictObject({
  pattern: z.string().min(1).max(2048),
  permission: z.enum(PermissionNames),
  decision: z.enum(['ask', 'block']),
});
export type SiteRule = z.infer<typeof RuleSchema>;
export function normalizeSitePattern(input: string): string {
  if (input.trim() === '*') return '*';
  const value = input.trim().replace(/\/$/, '');
  const wildcard = /^https?:\/\/\*\./i.test(value);
  const parsed = new URL(wildcard ? value.replace('://*.', '://horae-wildcard.') : value);
  if (
    !sideBrowserUrl(parsed.href) ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    parsed.hostname.includes('*') ||
    (wildcard && !parsed.hostname.slice('horae-wildcard.'.length))
  )
    throw new Error('请输入完整站点来源或子域模式');
  return wildcard ? parsed.origin.replace('://horae-wildcard.', '://*.') : parsed.origin;
}
export function siteDecision(rules: SiteRule[], value: string, permission: SiteRule['permission']) {
  const origin = new URL(value).origin;
  const candidates = rules.filter((rule) => rule.permission === permission);
  const exact = candidates.find((rule) => rule.pattern === origin);
  if (exact) return exact.decision;
  const address = new URL(origin);
  const matches = candidates.filter((rule) => {
    if (!rule.pattern.includes('://*.')) return false;
    const base = new URL(rule.pattern.replace('://*.', '://'));
    return (
      address.protocol === base.protocol &&
      address.port === base.port &&
      address.hostname.endsWith('.' + base.hostname)
    );
  });
  return (
    matches.sort((a, b) => b.pattern.length - a.pattern.length)[0]?.decision ??
    candidates.find((rule) => rule.pattern === '*')?.decision ??
    'ask'
  );
}

export const BookmarkSchema = z.strictObject({
  url,
  title: z.string().max(512),
  folder: z.string().max(512),
});
export type Bookmark = z.infer<typeof BookmarkSchema>;
export const ContactSchema = z.strictObject({
  id: identity,
  name: label,
  email: z.string().max(320),
  phone: z.string().max(60),
  address: z.string().max(512),
});
export type BrowserContact = z.infer<typeof ContactSchema>;
export interface BrowserVisit {
  id: string;
  url: string;
  title: string;
  at: string;
  taskId: string | null;
}
export interface BrowserDownload {
  id: string;
  url: string;
  name: string;
  path: string;
  at: string;
  taskId: string | null;
  state: string;
  received: number;
  total: number;
  attachment: string | null;
}
export interface BrowserPageInfo {
  id: string;
  profile: string;
  taskId: string | null;
  url: string;
  title: string;
  paused: boolean;
  source: BrowserSource;
}
export interface BrowserConnection {
  unavailable?: string | null;
  bridgeConfigured?: boolean;
  source: 'chrome' | 'edge';
  profile: string;
  name: string;
  connected: boolean;
  enabled: boolean;
  tabs: { id: string; title: string; url: string; taskId: string | null }[];
}
export interface BrowserWorkspaceView {
  preferences: BrowserPreferences;
  profiles: { id: string; name: string }[];
  profile: string;
  history: BrowserVisit[];
  downloads: BrowserDownload[];
  bookmarks: Bookmark[];
  contacts: BrowserContact[];
  passwords: { id: string; origin: string; username: string }[];
  extensions: {
    id: string;
    name: string;
    installed: boolean;
    enabled: boolean;
    permissions: string[];
    error: string | null;
  }[];
  rules: SiteRule[];
  pages: BrowserPageInfo[];
  connections: BrowserConnection[];
  externalTasks: string[];
}
const dataKind = z.enum(['history', 'storage', 'cache', 'downloads']);
const profile = { profile: identity };
export const BrowserWorkspaceInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), profile: identity.optional() }),
  z.strictObject({
    action: z.literal('preferences'),
    values: z.strictObject({
      control: z.boolean().optional(),
      webLinks: destination.optional(),
      localLinks: destination.optional(),
      fullAddress: z.boolean().optional(),
      historyAccess: z.enum(['ask', 'deny']).optional(),
      annotation: z.enum(['include', 'ask', 'text']).optional(),
      askSave: z.boolean().optional(),
      siteTools: z.boolean().optional(),
      developer: z.boolean().optional(),
      profile: identity.optional(),
    }),
  }),
  z.strictObject({ action: z.literal('profile'), name: label }),
  z.strictObject({ action: z.literal('directory') }),
  z.strictObject({
    action: z.literal('clear'),
    ...profile,
    kinds: z.array(dataKind).min(1).max(4),
  }),
  z.strictObject({
    action: z.literal('remove'),
    ...profile,
    kind: z.enum(['history', 'downloads', 'bookmarks', 'contacts', 'passwords', 'extensions']),
    id: identity.or(url),
  }),
  z.strictObject({
    action: z.literal('rule'),
    ...profile,
    rule: RuleSchema,
    remove: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('bookmarks'),
    ...profile,
    items: z.array(BookmarkSchema).max(5000),
  }),
  z.strictObject({
    action: z.literal('password'),
    ...profile,
    id: identity.optional(),
    origin: url,
    username: label,
    password: z.string().min(1).max(4096),
  }),
  z.strictObject({ action: z.literal('contact'), ...profile, contact: ContactSchema }),
  z.strictObject({
    action: z.literal('extension'),
    ...profile,
    id: identity,
    enabled: z.boolean(),
  }),
  z.strictObject({ action: z.literal('locate'), ...profile, id: identity }),
  z.strictObject({
    action: z.literal('page'),
    id: identity,
    operation: z.enum(['show', 'takeover', 'resume', 'devtools', 'close']),
  }),
  z.strictObject({
    action: z.literal('connect'),
    source: z.enum(['chrome', 'edge']),
    operation: z.enum(['setup', 'manage', 'enable', 'disable']),
  }),
  z.strictObject({ action: z.literal('returnBuiltin'), task: identity }),
  z.strictObject({
    action: z.literal('share'),
    source: z.enum(['chrome', 'edge']),
    ...profile,
    tab: identity,
    task: identity,
  }),
]);
export type BrowserWorkspaceInput = z.infer<typeof BrowserWorkspaceInputSchema>;
export const BrowserPageInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('link'),
    url,
    system: z.boolean().optional(),
    standalone: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal('linkMenu'), url }),
  z.strictObject({
    action: z.literal('fill'),
    id: identity,
    entry: identity,
    kind: z.enum(['contacts', 'passwords']),
  }),
  z.strictObject({ action: z.literal('capture'), id: identity, taskId: identity }),
  z.strictObject({ action: z.literal('discardCapture'), token: z.uuid() }),
  z.strictObject({
    action: z.literal('annotate'),
    token: z.uuid(),
    taskId: identity,
    rect: z.strictObject({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().positive().max(1),
      height: z.number().positive().max(1),
    }),
  }),
  z.strictObject({ action: z.literal('extensionOptions'), ...profile, id: identity }),
]);
export interface BrowserPageReply {
  url?: string;
  image?: string;
  filled?: number;
  width?: number;
  height?: number;
  token?: string;
  attachment?: string;
}
export type BrowserPageInput = z.infer<typeof BrowserPageInputSchema>;
