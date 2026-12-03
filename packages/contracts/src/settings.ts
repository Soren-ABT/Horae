import { z } from 'zod';

/**
 * Device-local settings that are not tied to a task or a model resource.
 * Values stay intentionally loose (string/number/boolean/objects) so new pages can ship
 * without a contract migration; the renderer owns the meaning of each key.
 *
 * Validation lives in `settings-keys.ts`: known keys are parsed through a
 * descriptor, every key is bounds-checked, and sensitive keys are refused.
 */
export const SettingsValuesSchema = z.record(z.string().min(1).max(64), z.unknown());

export const SettingsSnapshotSchema = z.strictObject({
  revision: z.number().int().positive(),
  values: SettingsValuesSchema,
});

export const SettingsPatchSchema = z.record(z.string().min(1).max(64), z.unknown());

/**
 * Write input.
 *
 * `expectedRevision` is optional so an older renderer keeps working, but every
 * page that shows the file must send it: two pages writing concurrently
 * otherwise lose one update silently, because the merge is a shallow spread.
 */
export const SettingsPatchInputSchema = z.strictObject({
  patch: SettingsPatchSchema,
  expectedRevision: z.number().int().positive().optional(),
});

/**
 * Reset result.
 *
 * Clearing `settings.json` alone does not restore defaults: four preference
 * mirrors and three panel widths live in `localStorage` and survive it. The main
 * process cannot touch renderer storage, so it returns the key list and the
 * renderer clears them before the reload.
 */
export const SettingsResetResultSchema = z.strictObject({
  snapshot: SettingsSnapshotSchema,
  clearLocalKeys: z.array(z.string().min(1).max(128)).max(64),
});

export type SettingsSnapshot = z.infer<typeof SettingsSnapshotSchema>;
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;
export type SettingsPatchInput = z.infer<typeof SettingsPatchInputSchema>;
export type SettingsResetResult = z.infer<typeof SettingsResetResultSchema>;
