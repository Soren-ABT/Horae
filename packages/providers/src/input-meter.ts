import { canonicalJson } from '../../contracts/src/index.js';
import type { ProviderRequest } from './types.js';

export function estimateImageTokens(image: { width: number; height: number }) {
  return Math.ceil(image.width / 16) * Math.ceil(image.height / 16) * 4;
}

/** Local conservative reservation over every field sent by the trusted native request builder. */
export function estimateModelInput(request: ProviderRequest): {
  inputTokens: number;
  inputBytes: number;
  outputReserve: number;
  method: 'utf8-visible-request-v1' | 'utf8-plus-image-patches-v1' | 'utf8-plus-video-v1';
} {
  const content = request.embedding
    ? canonicalJson(request.embedding)
    : request.native
      ? canonicalJson(request.native.body)
      : request.prompt;
  const inputBytes = Buffer.byteLength(content, 'utf8');
  const video = request.video;
  const sourceTokens =
    video && video.strategy !== 'frames'
      ? Math.ceil((video.durationMs ?? 180_000) / 1000) * 400
      : 0;
  const frameTokens =
    video?.frames.reduce((total, frame) => total + estimateImageTokens(frame), 0) ?? 0;
  return {
    inputTokens:
      inputBytes +
      Math.max(sourceTokens, frameTokens) +
      (request.images ?? []).reduce((n, image) => n + estimateImageTokens(image), 0),
    inputBytes:
      inputBytes +
      (video?.size ?? 0) +
      (request.images ?? []).reduce((n, image) => n + Buffer.byteLength(image.data, 'base64'), 0),
    outputReserve: request.maxOutputTokens,
    method: video
      ? 'utf8-plus-video-v1'
      : request.images?.length
        ? 'utf8-plus-image-patches-v1'
        : 'utf8-visible-request-v1',
  };
}
