import { z } from 'zod';
import { SettingsSnapshotSchema } from './settings.js';
import { HORAE_EVENT_CHANNEL } from './desktop-channels.js';
import { SideBrowserChangedEventSchema, SideBrowserShortcutEventSchema } from './side-browser.js';

/**
 * Push events from the main process to the renderer.
 *
 * Before this channel existed the only push was `horae:changed` — a payload-free
 * broadcast that made every listener refetch four RPCs. That shape cannot carry
 * progress, stream chunks or append notifications, so new capabilities had no
 * way to report intermediate state.
 *
 * Rules the channel keeps:
 *
 * - an event is a **notification**, never a source of truth: state still comes
 *   from a read method, so a dropped event degrades to a slower refresh;
 * - events are additive and discriminated by `type`, so a renderer built against
 *   an older list ignores what it does not know;
 * - payloads are small. Anything large goes through an artifact hash.
 *
 * The channel name itself lives in `desktop-channels.ts` because the preload
 * cannot import a module that pulls in `zod`; it re-exports it here for callers
 * that already depend on this file.
 */

export const DESKTOP_EVENT_CHANNEL = HORAE_EVENT_CHANNEL;

export const SettingsChangedEventSchema = z.strictObject({
  type: z.literal('settings.changed'),
  payload: SettingsSnapshotSchema,
});

export const DesktopEventSchema = z.discriminatedUnion('type', [
  SettingsChangedEventSchema,
  z.strictObject({ type: z.literal('browser.changed'), payload: z.strictObject({}) }),
  z.strictObject({
    type: z.literal('browser.attachment'),
    payload: z.strictObject({ taskId: z.string(), requestId: z.uuid() }),
  }),
  SideBrowserChangedEventSchema,
  SideBrowserShortcutEventSchema,
]);

export type SettingsChangedEvent = z.infer<typeof SettingsChangedEventSchema>;
export type DesktopEvent = z.infer<typeof DesktopEventSchema>;
