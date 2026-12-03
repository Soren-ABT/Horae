import { createHash } from 'node:crypto';
import { VideoUploadSchema, type VideoUpload } from '../../../packages/contracts/src/video.js';
import { acpParams, invalidParams } from './acp-transport.js';

export function readAcpPrompt(raw: unknown) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32)
    invalidParams('Expected one or more prompt blocks.');
  const text: string[] = [];
  let video: Pick<VideoUpload, 'data' | 'mimeType'> | undefined;
  for (const block of raw) {
    const item = acpParams(block);
    if (item.type === 'text' && typeof item.text === 'string') {
      text.push(item.text);
      continue;
    }
    if (item.type !== 'resource') invalidParams('This session accepts text and embedded context.');
    const resource = acpParams(item.resource);
    if (typeof resource.text === 'string') {
      text.push(resource.text);
      continue;
    }
    const mime = resource.mimeType;
    if (
      video ||
      !['video/mp4', 'video/webm', 'video/quicktime'].includes(String(mime)) ||
      typeof resource.blob !== 'string'
    )
      invalidParams('Embed at most one supported video clip.');
    video = { mimeType: mime as VideoUpload['mimeType'], data: resource.blob };
  }
  const message = text.join('\n').trim();
  if (!message || message.length > 32_768 || Buffer.byteLength(message) > 65_536)
    invalidParams('Prompt text is empty or exceeds the task limit.');
  return { message, video };
}

export function acpVideoInput(
  taskId: string,
  inputVersion: number,
  prompt: ReturnType<typeof readAcpPrompt>,
) {
  if (!prompt.video) return null;
  return VideoUploadSchema.parse({
    taskId,
    inputVersion,
    ...prompt.video,
    strategy: 'auto',
    promptHash: createHash('sha256').update(prompt.message).digest('hex'),
  });
}
