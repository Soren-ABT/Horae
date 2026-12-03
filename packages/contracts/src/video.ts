import { z } from 'zod';

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const VIDEO_LIMIT_BYTES = 8 * 1024 * 1024;
export const VIDEO_UPLOAD_LIMIT = 4 * Math.ceil(VIDEO_LIMIT_BYTES / 3) + 4096;
const Mime = z.enum(['video/mp4', 'video/webm', 'video/quicktime']);
const Version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Strategy = z.enum(['native', 'frames', 'auto']);
const coordinate = { taskId: Id, inputVersion: Version, promptHash: Hash };
export const VideoUploadSchema = z.strictObject({
  ...coordinate,
  mimeType: Mime,
  strategy: Strategy.default('auto'),
  data: z
    .string()
    .min(16)
    .max(VIDEO_UPLOAD_LIMIT - 4096)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});
export type VideoUpload = z.input<typeof VideoUploadSchema>;
export const VideoUploadReferenceSchema = VideoUploadSchema.omit({ data: true }).extend({
  uploadId: z.uuid(),
});
export const VideoUploadPartSchema = z.strictObject({
  uploadId: z.uuid(),
  offset: z.number().int().min(0).max(VIDEO_UPLOAD_LIMIT),
  data: z
    .string()
    .min(1)
    .max(512 * 1024)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});
export const VideoManifestSchema = z.strictObject({
  ...coordinate,
  mimeType: Mime,
  strategy: Strategy,
  artifactHash: Hash,
  size: z.number().int().min(12).max(VIDEO_LIMIT_BYTES),
  durationMs: z.number().int().positive().max(180_000).nullable(),
  frames: z
    .array(
      z.strictObject({
        artifactHash: Hash,
        timestampMs: z.number().int().nonnegative().max(180_000),
        width: z.number().int().min(1).max(1024),
        height: z.number().int().min(1).max(1024),
      }),
    )
    .max(6),
});
export type VideoManifest = z.infer<typeof VideoManifestSchema>;
export interface MaterializedVideo {
  manifest: VideoManifest;
  data?: string;
  frames?: Array<VideoManifest['frames'][number] & { data: string }>;
}
