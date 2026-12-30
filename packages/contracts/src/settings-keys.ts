import { z } from 'zod';

/**
 * Local copy of the three permission ids, deliberately not imported from
 * `sandbox.ts`: that module imports `index.ts`, and a settings → sandbox → index
 * cycle left `IdentifierSchema` undefined at module load.
 */
const LEGACY_PERMISSION_PRESETS: Readonly<Record<string, string>> = Object.freeze({
  'workspace-write.ask': 'ask',
  'workspace-write.never': 'ask',
  'read-only.ask': 'ask',
  'danger-full-access.never': 'full',
  'danger-full-access.ask': 'auto',
});
const PermissionModeSettingSchema = z.enum(['ask', 'auto', 'full']);

/**
 * Device-local settings live in `userData/settings.json` as a loose
 * `Record<string, unknown>`: a page can ship a new key without a migration, and
 * the renderer owns its meaning.
 *
 * That looseness has two costs this module removes:
 *
 * 1. a malformed value is stored and only fails later, inside a page that has no
 *    way to report the cause;
 * 2. there is nowhere to record "this value must never be persisted", while
 *    `settings.json` is also copied onto the renderer command line
 *    (`--horae-settings=…`) where any local process can read it.
 *
 * Known keys are described here and validated on write. Unknown keys stay
 * accepted — each page migrates to a descriptor at its own pace — but every key
 * is bounds-checked, and a key declared `sensitive` is refused outright: those
 * belong in the vault, never in this file.
 */

export const SETTINGS_LIMITS = Object.freeze({
  /** Same bound as `SettingsValuesSchema`; enforced again here for patch keys. */
  keyLength: 64,
  /** Whole-file ceiling, matching the main-process writer. */
  fileBytes: 262_144,
  /**
   * Per-value ceiling. Anything larger belongs in the runtime store: a single
   * oversized value would starve every other page once the file hits its limit.
   */
  valueBytes: 8_192,
});

export const SETTINGS_KEY_PATTERN = /^[a-z][A-Za-z0-9._-]{0,63}$/;

const appearanceFonts = ['theme', 'source-han', 'claude'] as const;

/** `appearance` — see `apps/desktop/src/renderer/features/settings/appearance-store.ts`. */
export const AppearanceSettingsSchema = z.object({
  style: z.enum(['daylight', 'paper', 'prism']).default('daylight'),
  prismLight: z.enum(['crystal', 'alabaster']).default('crystal'),
  prismDark: z.enum(['obsidian', 'charcoal']).default('obsidian'),
  font: z.enum(appearanceFonts).default('theme'),
  contentFont: z.enum(['interface', ...appearanceFonts]).default('interface'),
  colorMode: z.enum(['system', 'light', 'dark']).default('light'),
  interfaceSize: z.number().int().min(12).max(18).default(14),
  contentSize: z.number().int().min(13).max(22).nullable().default(null),
  uiScale: z.number().min(0.8).max(1.5).default(1),
  codeSize: z.number().int().min(11).max(20).default(13),
  motion: z.enum(['system', 'reduced', 'full']).default('system'),
  welcomeLayout: z.enum(['docked', 'centered']).default('docked'),
});

const NotificationChannelsSchema = z.object({
  'task-complete': z.boolean().default(true),
  approval: z.boolean().default(true),
  errors: z.boolean().default(true),
});

const QuietHoursSchema = z.object({
  enabled: z.boolean().default(false),
  // A clock time, not a duration: quiet hours may wrap midnight.
  start: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default('22:00'),
  end: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default('08:00'),
});

const DEFAULT_NOTIFICATIONS = {
  inApp: { 'task-complete': true, approval: true, errors: true },
  system: { 'task-complete': true, approval: true, errors: false },
  quiet: { enabled: false, start: '22:00', end: '08:00' },
} as const;

/** `uiPreferences` — see `apps/desktop/src/renderer/features/settings/preferences.ts`. */
export const UiPreferencesSettingsSchema = z.object({
  restoreLastView: z.boolean().default(true),
  defaultMode: z.enum(['coding', 'research', 'general']).default('coding'),
  sendKey: z.enum(['enter', 'ctrl-enter']).default('enter'),
  /**
   * Seeds new tasks only. `custom` is absent on purpose: it is derived from a
   * knob pair and can never be chosen directly.
   */
  defaultPermissionPreset: z
    .preprocess((value) => {
      if (typeof value !== 'string') return value;
      return LEGACY_PERMISSION_PRESETS[value] ?? (value === 'custom' ? 'ask' : value);
    }, PermissionModeSettingSchema)
    .default('ask'),
  notifications: z
    .object({
      inApp: NotificationChannelsSchema.default(DEFAULT_NOTIFICATIONS.inApp),
      system: NotificationChannelsSchema.default(DEFAULT_NOTIFICATIONS.system),
      quiet: QuietHoursSchema.default(DEFAULT_NOTIFICATIONS.quiet),
    })
    .default(DEFAULT_NOTIFICATIONS),
});

export interface SettingsKeyDescriptor {
  /** Key inside `settings.json`. */
  readonly key: string;
  /**
   * Parses and normalizes the stored value. The parsed result is what gets
   * persisted, so the file never holds a value no reader can interpret.
   */
  readonly schema: z.ZodType;
  /** Value used when the key is absent, so readers do not each invent a default. */
  readonly fallback: unknown;
  readonly summary: string;
}

/**
 * Keys with a validated shape. Growing this list is additive: an unknown key is
 * still accepted, it just gets the generic bounds instead of a typed default.
 */
export const SETTINGS_KEYS: readonly SettingsKeyDescriptor[] = Object.freeze([
  {
    key: 'appearance',
    schema: AppearanceSettingsSchema,
    fallback: AppearanceSettingsSchema.parse({}),
    summary: 'Interface style, color mode, fonts, type sizes, scale and motion preference.',
  },
  {
    key: 'uiPreferences',
    schema: UiPreferencesSettingsSchema,
    fallback: {
      restoreLastView: true,
      defaultMode: 'coding',
      sendKey: 'enter',
      defaultPermissionPreset: 'ask',
      notifications: DEFAULT_NOTIFICATIONS,
    },
    summary: 'Restore-last-view, default work mode, send key and notification topics.',
  },
]);

const KEY_BY_NAME = new Map(SETTINGS_KEYS.map((descriptor) => [descriptor.key, descriptor]));

export function findSettingsKey(key: string): SettingsKeyDescriptor | undefined {
  return KEY_BY_NAME.get(key);
}

/**
 * Keys that must never be written to `settings.json`.
 *
 * The list is intentionally short today; it exists so the rule is enforced by
 * code rather than by reviewer memory once the first credential-shaped setting
 * (update feed token, connector env, account token) appears.
 */
export const SENSITIVE_SETTINGS_KEYS: readonly string[] = Object.freeze([
  'apiKey',
  'accessToken',
  'refreshToken',
  'connectorEnv',
  'updateFeedToken',
  'accountToken',
]);

/** localStorage keys that mirror a device preference and must die with it. */
export const SETTINGS_LOCAL_KEYS: readonly string[] = Object.freeze([
  'horae.appearance.v1',
  'horae.preferences.v1',
  'horae.display-profile.v1',
  'horae.navigation-view.v1',
  'horae.artifact-reader-width.v1',
  'horae.comparison-reader-width.v1',
  'horae.sidebar-width.v1',
]);

export const SettingsKeyRejectionSchema = z.strictObject({
  key: z.string(),
  code: z.enum(['SETTINGS_KEY_INVALID', 'SETTINGS_KEY_SENSITIVE', 'SETTINGS_VALUE_INVALID']),
  message: z.string(),
});
export type SettingsKeyRejection = z.infer<typeof SettingsKeyRejectionSchema>;

const UTF8 = new TextEncoder();

/**
 * UTF-8 byte length of the encoded value.
 *
 * `TextEncoder` rather than `Buffer.byteLength` because this module is also
 * imported by the sandboxed renderer, where Node globals do not exist.
 */
function encodedBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : UTF8.encode(json).length;
}

/**
 * Validate one patch and return the canonical replacement map.
 *
 * Throws on the first offending key rather than silently dropping it: a page
 * that wrote the wrong shape should hear about it while the user is still on it.
 */
export function validateSettingsPatch(patch: Record<string, unknown>): Record<string, unknown> {
  const validated: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!SETTINGS_KEY_PATTERN.test(key) || key.length > SETTINGS_LIMITS.keyLength)
      throw new Error(`SETTINGS_KEY_INVALID: ${key}`);
    if (SENSITIVE_SETTINGS_KEYS.includes(key)) throw new Error(`SETTINGS_KEY_SENSITIVE: ${key}`);
    const descriptor = KEY_BY_NAME.get(key);
    if (descriptor === undefined) {
      if (encodedBytes(value) > SETTINGS_LIMITS.valueBytes)
        throw new Error(`SETTINGS_VALUE_INVALID: ${key}`);
      validated[key] = value;
      continue;
    }
    const parsed = descriptor.schema.safeParse(value);
    if (!parsed.success) throw new Error(`SETTINGS_VALUE_INVALID: ${key}`);
    if (encodedBytes(parsed.data) > SETTINGS_LIMITS.valueBytes)
      throw new Error(`SETTINGS_VALUE_INVALID: ${key}`);
    validated[key] = parsed.data;
  }
  return validated;
}

/** Fill in typed defaults for absent known keys; unknown keys pass through untouched. */
export function resolveSettingsValues(values: Record<string, unknown>): Record<string, unknown> {
  const resolved: Record<string, unknown> = { ...values };
  for (const descriptor of SETTINGS_KEYS) {
    if (resolved[descriptor.key] !== undefined) continue;
    resolved[descriptor.key] = descriptor.fallback;
  }
  return resolved;
}
