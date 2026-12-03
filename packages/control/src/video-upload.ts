import { randomUUID } from 'node:crypto';
import { HoraeError } from '../../contracts/src/index.js';
import {
  VIDEO_UPLOAD_LIMIT,
  VideoUploadPartSchema,
  VideoUploadReferenceSchema,
  VideoUploadSchema,
  type VideoManifest,
  type VideoUpload,
} from '../../contracts/src/video.js';

const PART = 512 * 1024;
export async function uploadVideo(
  port: { request<T>(method: string, input?: unknown): Promise<T> },
  raw: VideoUpload,
): Promise<VideoManifest> {
  const { data, ...metadata } = VideoUploadSchema.parse(raw);
  if (data.length <= PART) return port.request('desktop.stageVideo', { ...metadata, data });
  const uploadId = randomUUID();
  for (let offset = 0; offset < data.length; offset += PART)
    await port.request('desktop.stageVideoPart', {
      uploadId,
      offset,
      data: data.slice(offset, offset + PART),
    });
  return port.request('desktop.stageVideo', { ...metadata, uploadId });
}

export class VideoUploads {
  private readonly active = new Map<string, { offset: number; parts: string[]; expires: number }>();

  async part(raw: unknown): Promise<boolean> {
    const { uploadId, offset, data } = VideoUploadPartSchema.parse(raw);
    const now = Date.now();
    for (const [id, upload] of this.active) if (upload.expires <= now) this.active.delete(id);
    const current = this.active.get(uploadId) ?? { offset: 0, parts: [], expires: now + 60_000 };
    if (
      offset !== current.offset ||
      current.offset + data.length > VIDEO_UPLOAD_LIMIT ||
      (!offset && this.active.size >= 8)
    )
      throw new HoraeError('VIDEO_UPLOAD_CONFLICT', 'The video upload position is no longer valid');
    current.parts.push(data);
    current.offset += data.length;
    this.active.set(uploadId, current);
    return true;
  }

  take(raw: unknown): VideoUpload {
    const reference = VideoUploadReferenceSchema.safeParse(raw);
    if (!reference.success) return VideoUploadSchema.parse(raw);
    const { uploadId, ...metadata } = reference.data;
    const entry = this.active.get(uploadId);
    this.active.delete(uploadId);
    if (!entry || entry.expires <= Date.now())
      throw new HoraeError('VIDEO_UPLOAD_UNAVAILABLE', 'The pending upload is unavailable');
    return VideoUploadSchema.parse({ ...metadata, data: entry.parts.join('') });
  }

  clear(): void {
    this.active.clear();
  }
}
