import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';
import { VIDEO_LIMIT_BYTES, VideoUploadSchema } from '../../../packages/contracts/src/video.js';
import { sessionClient } from './session-client.js';

export async function runVideoCli(args: string[]) {
  const {
    values,
    positionals: [action, path, ...tail],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      prompt: { type: 'string' },
      session: { type: 'string' },
      server: { type: 'string' },
      strategy: { type: 'string' },
      model: { type: 'string' },
    },
  });
  const prompt = values.prompt?.trim();
  if (action !== 'prompt' || !path || !prompt || tail.length)
    throw new Error(
      'Use video prompt <file> --prompt <text> [--session <id>] [--strategy native|frames|auto].',
    );
  const modelEntryId = values.model;
  if (values.session && modelEntryId) throw new Error('Choose the model when creating a session.');
  const requestId = 'video-' + randomUUID();
  const api = sessionClient(values.server);
  const current = values.session ? await api.session(values.session) : null;
  const taskId = current?.id ?? requestId;
  const file = await stat(path);
  if (!file.isFile() || file.size > VIDEO_LIMIT_BYTES)
    throw new Error('Use a video file no larger than 8 MiB.');
  const extension = extname(path).toLowerCase();
  const mimeType = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' }[
    extension
  ];
  const attached = await api.stageVideo(
    VideoUploadSchema.parse({
      taskId,
      inputVersion: (current?.fence.inputVersion ?? 0) + 1,
      promptHash: createHash('sha256').update(prompt).digest('hex'),
      mimeType,
      strategy: values.strategy ?? 'auto',
      data: (await readFile(path)).toString('base64'),
    }),
  );
  const run = current
    ? await api.submit(taskId, { requestId, prompt, fence: current.fence })
    : await api.start({
        requestId,
        sessionId: taskId,
        prompt,
        ...(modelEntryId ? { modelEntryId } : {}),
      });
  return { run, attached };
}
