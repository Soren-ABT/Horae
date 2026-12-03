import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import {
  VIDEO_LIMIT_BYTES,
  VideoManifestSchema,
  VideoUploadSchema,
  type VideoManifest,
} from '../../contracts/src/video.js';
import {
  nativeExecutable,
  prepareNativeSandbox,
  type NativeSandbox,
} from '../../host/src/native-sandbox.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { ArtifactStore } from '../../storage/src/index.js';

const PREFIX = 'horae-video-';

function sourceBytes(input: ReturnType<typeof VideoUploadSchema.parse>): Buffer {
  const data = Buffer.from(input.data, 'base64');
  const qt = data.subarray(4, 8).toString('ascii') === 'ftyp';
  const ebml = data.subarray(0, 4).toString('hex') === '1a45dfa3';
  if (
    data.length < 12 ||
    data.length > VIDEO_LIMIT_BYTES ||
    data.toString('base64') !== input.data ||
    (input.mimeType === 'video/webm' ? !ebml : !qt)
  )
    throw new HoraeError(
      'VIDEO_CONTAINER_INVALID',
      'The original bytes do not match this video container',
    );
  return data;
}

function sizeOfJpeg(bytes: Buffer): { width: number; height: number } {
  if (bytes.readUInt16BE(0) !== 0xffd8) throw new Error('VIDEO_FRAME_NOT_JPEG');
  for (let i = 2; i + 9 < bytes.length;) {
    const marker = bytes.readUInt16BE(i);
    const length = bytes.readUInt16BE(i + 2);
    if (marker === 0xffc0 || marker === 0xffc2)
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
    if (length < 2) break;
    i += 2 + length;
  }
  throw new Error('VIDEO_FRAME_SIZE_INVALID');
}

async function decodeVideo(
  data: Buffer,
  mime: VideoManifest['mimeType'],
  artifacts: Pick<ArtifactStore, 'put'>,
  signal: AbortSignal,
) {
  const [ffmpeg, ffprobe] = await Promise.all([
    nativeExecutable(process.env.HORAE_FFMPEG_PATH ?? 'ffmpeg'),
    nativeExecutable(process.env.HORAE_FFPROBE_PATH ?? 'ffprobe'),
  ]);
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, PREFIX));
  let sandbox: NativeSandbox | undefined;
  try {
    const workspace = join(directory, 'workspace'),
      temporary = join(directory, 'tmp'),
      runtime = join(directory, 'runtime');
    await Promise.all([workspace, temporary, runtime].map((path) => mkdir(path)));
    sandbox = await prepareNativeSandbox({
      directory,
      workspace,
      temporary,
      runtime,
      writable: true,
    });
    const name = mime === 'video/webm' ? 'input.webm' : 'input.mp4';
    await writeFile(join(workspace, name), data, { flag: 'wx' });
    const run = async (exe: string, args: string[], timeoutMs: number) => {
      const value = await sandbox!.run(
        {
          exe,
          argv: [exe, ...args],
          cwd: workspace,
          stdin: null,
          env: {},
          timeoutMs,
          maxOutputBytes: 48 * 1024,
        },
        signal,
      );
      if (
        !value.launched ||
        value.outcome.timedOut ||
        value.outcome.exitCode !== 0 ||
        value.outcome.truncated
      )
        throw new HoraeError(
          'VIDEO_DECODER_FAILED',
          'The isolated video decoder could not process the clip',
        );
      return value.outcome.stdout;
    };
    const safe = [
      '-v',
      'error',
      '-protocol_whitelist',
      'file,pipe',
      '-format_whitelist',
      'mov,matroska,webm',
    ];
    const probe = JSON.parse(
      await run(
        ffprobe,
        [
          ...safe,
          '-select_streams',
          'v:0',
          '-show_entries',
          'format=duration:stream=width,height',
          '-of',
          'json',
          name,
        ],
        5_000,
      ),
    );
    const durationMs = Math.round(Number(probe.format?.duration) * 1000);
    const video = probe.streams?.[0];
    if (
      !Number.isSafeInteger(durationMs) ||
      durationMs <= 0 ||
      durationMs > 180_000 ||
      !video?.width ||
      !video.height ||
      video.width * video.height > 8_847_360
    )
      throw new HoraeError(
        'VIDEO_LENGTH_OR_DIMENSIONS',
        'Video duration or dimensions exceed the supported limit',
      );
    const frames: VideoManifest['frames'] = [];
    const count = Math.min(6, Math.max(1, Math.ceil(durationMs / 1500)));
    for (let i = 0; i < count; i++) {
      const timestampMs = Math.floor((durationMs * i) / count);
      const file = 'frame-' + i + '.jpg';
      await run(
        ffmpeg,
        [
          ...safe,
          '-threads',
          '1',
          '-ss',
          (timestampMs / 1000).toFixed(3),
          '-i',
          name,
          '-an',
          '-frames:v',
          '1',
          '-vf',
          "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease",
          '-q:v',
          '5',
          file,
        ],
        6_000,
      );
      const bytes = await readFile(join(workspace, file));
      if (bytes.length > 512 * 1024) throw new Error('VIDEO_FRAME_LIMIT');
      frames.push({ ...sizeOfJpeg(bytes), timestampMs, artifactHash: artifacts.put(bytes).hash });
    }
    return { durationMs, frames };
  } finally {
    try {
      await sandbox?.close();
    } finally {
      const resolved = await realpath(directory).catch(() => null);
      if (resolved && dirname(resolved) === root && basename(resolved).startsWith(PREFIX))
        await rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
}

export async function stageVideo(
  client: Pick<KernelClient, 'request'>,
  artifacts: Pick<ArtifactStore, 'put'>,
  raw: unknown,
) {
  const { data: _data, ...input } = VideoUploadSchema.parse(raw);
  const data = sourceBytes({ ...input, data: _data });
  let frames: VideoManifest['frames'] = [],
    durationMs: number | null = null;
  if (input.strategy !== 'native') {
    try {
      ({ durationMs, frames } = await decodeVideo(
        data,
        input.mimeType,
        artifacts,
        AbortSignal.timeout(45_000),
      ));
    } catch (error) {
      if (
        input.strategy === 'frames' ||
        (error instanceof HoraeError && error.code !== 'VIDEO_DECODER_FAILED')
      )
        throw error;
    }
  }
  const manifest = VideoManifestSchema.parse({
    ...input,
    artifactHash: artifacts.put(data).hash,
    size: data.length,
    durationMs,
    frames,
  });
  return client.request<VideoManifest>('video.stage', manifest);
}
