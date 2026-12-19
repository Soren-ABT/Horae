import { IdentifierSchema as Id, Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';

/** A single task tool dispatches to its authorized built-in page or a user-shared browser tab. */
export const BROWSER_POLICY_VERSION = 'browser-v1' as const;
export const BROWSER_TOOL_NAME = 'browser.control' as const;

export const BROWSER_LIMITS = Object.freeze({
  url: 2_048,
  origins: 64,
  snapshotBytes: 24 * 1024,
  resultBytes: 32 * 1024,
  textBytes: 16 * 1024,
  elements: 200,
  typeBytes: 4_000,
  resultTimeoutMs: 90_000,
  claimWaitMs: 8_000,
});

const Timestamp = z.string().min(1).max(64);

/** Only http(s) pages are reachable; file:, data:, javascript: and friends are denied. */
export const BrowserUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(BROWSER_LIMITS.url)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, 'Expected an http(s) URL without embedded credentials');

/** An exact origin, never a wildcard: grants are added for the page the user approved. */
export const BrowserOriginSchema = z
  .string()
  .min(1)
  .max(BROWSER_LIMITS.url)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.origin === value &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }, 'Expected an exact http(s) origin');

export function browserOriginOf(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error('BROWSER_URL_SCHEME_DENIED');
  if (parsed.username || parsed.password) throw new Error('BROWSER_URL_CREDENTIALS_DENIED');
  return parsed.origin;
}

export function browserOriginAllowed(url: string, origins: readonly string[]): boolean {
  try {
    const origin = browserOriginOf(url);
    return origins.includes(origin);
  } catch {
    return false;
  }
}

export const BrowserTabIdSchema = z.string().regex(/^tab-[a-f0-9]{16}$/);
export const BrowserRefSchema = z.string().regex(/^e[1-9][0-9]{0,9}$/);

export const BROWSER_KEYS = [
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Space',
] as const;
export const BrowserKeySchema = z.enum(BROWSER_KEYS);
export type BrowserKey = z.infer<typeof BrowserKeySchema>;

const Tab = { tabId: BrowserTabIdSchema };

const WaitCondition = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('url'),
    url: BrowserUrlSchema,
    match: z.enum(['exact', 'prefix']),
  }),
  z.strictObject({
    kind: z.literal('text'),
    text: z.string().trim().min(1).max(300),
    state: z.enum(['present', 'absent']),
  }),
  z.strictObject({
    kind: z.literal('element'),
    role: z.enum([
      'button',
      'link',
      'textbox',
      'searchbox',
      'combobox',
      'checkbox',
      'radio',
      'switch',
      'tab',
    ]),
    name: z.string().trim().min(1).max(200).optional(),
    state: z.enum(['visible', 'enabled', 'hidden']),
  }),
]);
export type BrowserWaitCondition = z.infer<typeof WaitCondition>;

export const BrowserCommandSchema = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('open'),
    url: BrowserUrlSchema,
    newTab: z.boolean().optional(),
    source: z.enum(['builtin', 'chrome', 'edge']).optional(),
  }),
  z.strictObject({
    command: z.literal('navigate'),
    ...Tab,
    url: BrowserUrlSchema,
  }),
  z.strictObject({
    command: z.literal('snapshot'),
    ...Tab,
  }),
  z
    .strictObject({
      command: z.literal('wait'),
      ...Tab,
      condition: WaitCondition,
      timeoutMs: z.number().int().min(1).max(30000).optional(),
      stableForMs: z.number().int().min(0).max(5000).optional(),
    })
    .refine(
      (v) => (v.stableForMs ?? 0) <= (v.timeoutMs ?? 10000),
      'Stability must fit within timeout',
    )
    .describe(
      'Wait for a URL, visible text or named control in the top-level document. Default timeout 10s. On timeout inspect the observation before repeating an action.',
    ),
  z.strictObject({
    command: z.literal('click'),
    ...Tab,
    ref: BrowserRefSchema,
  }),
  z.strictObject({
    command: z.literal('type'),
    ...Tab,
    ref: BrowserRefSchema,
    text: z.string().min(1).max(BROWSER_LIMITS.typeBytes),
    submit: z.boolean().default(false),
  }),
  z.strictObject({
    command: z.literal('press'),
    ...Tab,
    key: BrowserKeySchema,
  }),
  z.strictObject({
    command: z.literal('scroll'),
    ...Tab,
    direction: z.enum(['up', 'down']),
    pages: z.number().int().min(1).max(10).default(1),
  }),
  z.strictObject({
    command: z.literal('screenshot'),
    ...Tab,
  }),
  z.strictObject({
    command: z.literal('history'),
    query: z.string().max(160),
    days: z.number().int().min(1).max(90),
    site: BrowserOriginSchema.optional(),
  }),
  z.strictObject({ command: z.literal('download'), ...Tab, url: BrowserUrlSchema }),
  z.strictObject({ command: z.literal('upload'), ...Tab, ref: BrowserRefSchema }),
  z.strictObject({ command: z.literal('tools'), ...Tab }),
  z.strictObject({
    command: z.literal('invoke'),
    ...Tab,
    name: z.string().min(1).max(128),
    input: z.string().max(4000),
  }),
  z.strictObject({ command: z.literal('diagnose'), ...Tab }),
  z.strictObject({ command: z.literal('handoff'), ...Tab }),
  z.strictObject({
    command: z.literal('site'),
    ...Tab,
    operation: z.enum(['github.search', 'github.issues']),
    query: z.string().max(150).optional(),
  }),
  z.strictObject({
    command: z.literal('batch'),
    ...Tab,
    actions: z
      .array(
        z.discriminatedUnion('command', [
          z.strictObject({ command: z.literal('click'), ref: BrowserRefSchema }),
          z.strictObject({
            command: z.literal('scroll'),
            direction: z.enum(['up', 'down']),
            pages: z.number().int().min(1).max(10),
          }),
          z.strictObject({ command: z.literal('snapshot') }),
        ]),
      )
      .min(1)
      .max(8),
  }),
  z.strictObject({
    command: z.literal('close'),
    ...Tab,
  }),
]);
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;

/**
 * The single browser tool.
 *
 * One tool keeps the capability gate, the approval card and the result budget in
 * one place. The command field is the actual action; the host validates it again
 * before touching a page.
 */
export const BrowserToolCallSchema = z
  .strictObject({
    name: z.literal(BROWSER_TOOL_NAME),
    arguments: BrowserCommandSchema,
  })
  .describe(
    'Start in the Horae work profile. Open grants an exact origin for this task. A user-shared Chrome or Edge tab stays bound until released. Snapshot returns stable refs. Use handoff for login or verification. History requires user selection. File transfer, website tools, current-page diagnostics, GitHub reads and bounded batches have separate controls. Never repeat a submission with an unknown result.',
  );
export type BrowserToolCall = z.infer<typeof BrowserToolCallSchema>;

export const BrowserGrantSchema = z.strictObject({
  taskId: Id,
  origins: z.array(BrowserOriginSchema).min(1).max(BROWSER_LIMITS.origins),
  authorizationVersion: z.number().int().min(1),
  state: z.enum(['ACTIVE', 'REVOKED']),
  policyVersion: z.literal(BROWSER_POLICY_VERSION),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BrowserGrant = z.infer<typeof BrowserGrantSchema>;

export const BROWSER_RESULT_STATUSES = [
  'OK',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'DENIED',
  'TIMEOUT',
  'ERROR',
] as const;
export const BrowserResultStatusSchema = z.enum(BROWSER_RESULT_STATUSES);
export type BrowserResultStatus = z.infer<typeof BrowserResultStatusSchema>;

export const BROWSER_COMMANDS = [
  'open',
  'navigate',
  'snapshot',
  'wait',
  'click',
  'type',
  'press',
  'scroll',
  'screenshot',
  'close',
  'history',
  'download',
  'upload',
  'tools',
  'invoke',
  'diagnose',
  'handoff',
  'site',
  'batch',
] as const;
export const BrowserCommandNameSchema = z.enum(BROWSER_COMMANDS);
export type BrowserCommandName = z.infer<typeof BrowserCommandNameSchema>;

export const BrowserToolResultSchema = z
  .strictObject({
    status: BrowserResultStatusSchema,
    command: BrowserCommandNameSchema,
    tabId: BrowserTabIdSchema.nullable(),
    url: z.string().max(BROWSER_LIMITS.url).nullable(),
    title: z.string().max(512).nullable(),
    /** Snapshot text, or a short human-readable message for other commands. */
    text: z.string().max(BROWSER_LIMITS.snapshotBytes).nullable(),
    truncated: z.boolean(),
    /** Absolute PNG path; the file is written by the desktop host, never the daemon. */
    screenshotPath: z.string().max(4_096).nullable(),
    bytes: z.number().int().min(0).max(BROWSER_LIMITS.resultBytes),
    scannedBytes: z.number().int().min(0).max(BROWSER_LIMITS.snapshotBytes),
    elapsedMs: z.number().int().min(0).max(600_000),
    message: z.string().max(2_048).nullable(),
    userFeedback: z.string().max(2_048).optional(),
  })
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= BROWSER_LIMITS.resultBytes,
    'Browser result exceeds 32 KiB',
  );
export type BrowserToolResult = z.infer<typeof BrowserToolResultSchema>;

export const BrowserToolReceiptSchema = z.strictObject({
  version: z.literal(1),
  requestId: Id,
  attemptId: Id,
  argsHash: Hash,
  executorVersion: z.literal('browser-v1'),
  resultArtifactHash: Hash,
});
export type BrowserToolReceipt = z.infer<typeof BrowserToolReceiptSchema>;

/** A released browser command. The daemon keeps the grant; the desktop host executes it. */
export interface BrowserToolDescriptor {
  requestId: string;
  attemptId: string;
  argsHash: string;
  call: BrowserToolCall;
  browser: { origins: string[]; authorizationVersion?: number };
  taskId: string;
}

export interface BrowserCommandEnvelope {
  id: string;
  taskId: string;
  call: BrowserToolCall;
  origins: string[];
  deadlineAt: string;
  authorizationVersion?: number;
}

export const BrowserClaimInputSchema = z.strictObject({
  waitMs: z.number().int().min(0).max(BROWSER_LIMITS.claimWaitMs).default(6_000),
});
export type BrowserClaimInput = z.infer<typeof BrowserClaimInputSchema>;

export const BrowserSettleInputSchema = z.strictObject({
  id: Id,
  taskId: Id,
  result: BrowserToolResultSchema,
});
export type BrowserSettleInput = z.infer<typeof BrowserSettleInputSchema>;
