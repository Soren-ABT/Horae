import { z } from 'zod';

export const ReleaseChannelSchema = z.enum(['stable', 'preview']);
export type ReleaseChannel = z.infer<typeof ReleaseChannelSchema>;
export const ReleaseVersionSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-preview\.(0|[1-9]\d{0,5}))?$/u);
export const ReleasePlatformSchema = z.enum(['win32-x64', 'linux-x64', 'darwin-arm64']);
export type ReleasePlatform = z.infer<typeof ReleasePlatformSchema>;

export const ReleaseManifestSchema = z
  .strictObject({
    format: z.literal(1),
    channel: ReleaseChannelSchema,
    platform: ReleasePlatformSchema,
    version: ReleaseVersionSchema,
    asset: z.strictObject({
      filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,180}$/u),
      bytes: z
        .number()
        .int()
        .positive()
        .max(2 * 1024 ** 3),
      sha512: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
    }),
  })
  .superRefine((manifest, context) => {
    const extension = { 'win32-x64': '.exe', 'linux-x64': '.AppImage', 'darwin-arm64': '.zip' }[
      manifest.platform
    ];
    if (
      !manifest.asset.filename.endsWith(extension) ||
      (manifest.channel === 'stable') !== !manifest.version.includes('-')
    )
      context.addIssue({
        code: 'custom',
        message: 'Release target, channel and version must agree',
      });
  });
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const ReleaseFeedSchema = z.strictObject({
  format: z.literal(1),
  origin: z.string().url().max(512),
  publicKey: z.string().min(32).max(256),
  channel: ReleaseChannelSchema,
  windowsPublisher: z.string().trim().min(1).max(200).optional(),
});
export type ReleaseFeed = z.infer<typeof ReleaseFeedSchema>;

export const DesktopUpdateCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('channel'), channel: ReleaseChannelSchema }),
  z.strictObject({ action: z.literal('check') }),
  z.strictObject({ action: z.literal('download') }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('install') }),
]);
export type DesktopUpdateCommand = z.infer<typeof DesktopUpdateCommandSchema>;

export interface DesktopUpdateStatus {
  state:
    | 'UNAVAILABLE'
    | 'IDLE'
    | 'CHECKING'
    | 'AVAILABLE'
    | 'DOWNLOADING'
    | 'DOWNLOADED'
    | 'PREPARING'
    | 'INSTALLING'
    | 'INTERRUPTED'
    | 'FAILED';
  channel: ReleaseChannel;
  runningVersion: string;
  version: string | null;
  percent: number | null;
  failure: string | null;
}
