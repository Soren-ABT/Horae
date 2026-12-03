import { z } from 'zod';

const MAX_URL_LENGTH = 4_096;

export function sideBrowserUrl(value: string): string | null {
  if (value.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || url.href.length > MAX_URL_LENGTH) return null;
    return url.href;
  } catch {
    return null;
  }
}

const ViewportId = z.uuid();
const SideBrowserBoundsSchema = z.strictObject({
  x: z.number().int().min(0).max(16_384),
  y: z.number().int().min(0).max(16_384),
  width: z.number().int().min(1).max(16_384),
  height: z.number().int().min(1).max(16_384),
});

export const SideBrowserInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('NAVIGATE'),
    viewportId: ViewportId,
    url: z.string().max(MAX_URL_LENGTH).refine(sideBrowserUrl, 'Expected an HTTP(S) address'),
  }),
  z.strictObject({
    action: z.literal('LAYOUT'),
    viewportId: ViewportId,
    bounds: SideBrowserBoundsSchema.nullable(),
  }),
  z.strictObject({
    action: z.enum(['READ', 'BACK', 'FORWARD', 'RELOAD', 'STOP', 'CLOSE']),
    viewportId: ViewportId,
  }),
]);

export const SideBrowserChangedEventSchema = z.strictObject({
  type: z.literal('sideBrowser.changed'),
  payload: z.strictObject({ viewportId: ViewportId }),
});

const TabShortcut = z.enum(['address', 'new', 'close', 'next', 'previous']);
export type SideTabShortcut = z.infer<typeof TabShortcut>;
export const SideBrowserShortcutEventSchema = z.strictObject({
  type: z.literal('sideBrowser.shortcut'),
  payload: z.strictObject({ viewportId: ViewportId, shortcut: TabShortcut }),
});

export function sideTabShortcut(key: string, shift: boolean): SideTabShortcut | undefined {
  switch (key.toLowerCase()) {
    case 'tab':
      return shift ? 'previous' : 'next';
    case 'l':
      return shift ? undefined : 'address';
    case 'w':
      return shift ? undefined : 'close';
    case 't':
      return shift ? undefined : 'new';
    case 'b':
      return shift ? 'new' : undefined;
  }
}

export type SideBrowserBounds = z.infer<typeof SideBrowserBoundsSchema>;
export type SideBrowserInput = z.infer<typeof SideBrowserInputSchema>;
export interface SideBrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
  downloadBlocked: boolean;
  fullAddress?: boolean;
  profile?: string;
}
