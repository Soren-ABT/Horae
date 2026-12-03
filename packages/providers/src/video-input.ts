import type { MaterializedVideo } from '../../contracts/src/video.js';
import type { ProviderKind } from './types.js';

function appendUser(
  history: unknown,
  key: 'content' | 'parts',
  initial: (text: string) => unknown,
  parts: unknown[],
) {
  const before = Array.isArray(history)
    ? history
    : typeof history === 'string'
      ? [{ role: 'user', [key]: [initial(history)] }]
      : [];
  return [...before, { role: 'user', [key]: parts }];
}

/** Transport-only binary projection. The durable request contains digests and timestamps. */
export function addVideoInput(
  provider: ProviderKind,
  original: Record<string, unknown>,
  video: MaterializedVideo,
) {
  if (video.data) {
    if (provider !== 'google') throw new Error('NATIVE_VIDEO_REQUIRES_GEMINI');
    return {
      ...original,
      contents: appendUser(original.contents, 'parts', (text) => ({ text }), [
        { text: 'Video supplied with the current user prompt.' },
        { inlineData: { mimeType: video.manifest.mimeType, data: video.data } },
      ]),
    };
  }
  const list = video.frames;
  if (!list?.length) throw new Error('VIDEO_FRAMES_MISSING');
  const timestamp = (frame: (typeof list)[number]) =>
    `Video frame at ${(frame.timestampMs / 1000).toFixed(3)} seconds.`;
  if (provider === 'openai') {
    const parts = list.flatMap((frame) => [
      { type: 'input_text', text: timestamp(frame) },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,' + frame.data, detail: 'high' },
    ]);
    return {
      ...original,
      input: appendUser(original.input, 'content', (text) => ({ type: 'input_text', text }), parts),
    };
  }
  if (provider === 'anthropic') {
    const parts = list.flatMap((frame) => [
      { type: 'text', text: timestamp(frame) },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: frame.data } },
    ]);
    return {
      ...original,
      messages: appendUser(original.messages, 'content', (text) => ({ type: 'text', text }), parts),
    };
  }
  const parts = list.flatMap((frame) => [
    { text: timestamp(frame) },
    { inlineData: { mimeType: 'image/jpeg', data: frame.data } },
  ]);
  return {
    ...original,
    contents: appendUser(original.contents, 'parts', (text) => ({ text }), parts),
  };
}
